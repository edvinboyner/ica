/**
 * Ren logik för ICA:s "decorate"-anrop:
 *
 *   PUT /stores/{butik}/api/webproductpagews/v6/products   (kropp: lista med productId)
 *
 * Ett enda anrop per butik ger hyllpris, aktuellt pris och kampanjer för hela
 * korgen – i stället för sortiment (2 anrop) + en sökning per vara och butik.
 * Verifierat manuellt: svaret är butiksspecifikt och kampanjerna kommer även för
 * andra butiker än användarens egen (se docs/rate-limit-plan.md).
 *
 * Inga chrome.*- eller fetch-anrop här, så allt går att enhetstesta. De injicerade
 * funktionerna (mainWorld.ts) returnerar RÅA svarsfält; all tolkning sker här.
 */
import type { LookupStatus } from "../api/callLog";
import type { Product } from "../api/types";

/** Största antal id per anrop. ICA:s egen sida har skickat 24 i ett anrop. */
export const DECORATE_MAX_IDS = 24;

// ─── Indata till den injicerade funktionen (ren data) ────────────────────────

/** En vara att slå upp. Antalet behövs för att avgöra om ett flerköpserbjudande gäller. */
export interface DecorateItem {
  productId: string;
  quantity: number;
  /**
   * True för en vara som INTE ligger i korgen utan fyller upp anropet (se itemHistory.ts).
   * Ett anrop kostar lika mycket oavsett om det har 3 eller 24 id, så fyllnadsvaror
   * hämtas i förväg utan extra anrop. De ingår aldrig i jämförelsen och räknas inte som "saknas".
   */
  extra?: boolean;
}

/** Ett anrop: en butik och högst DECORATE_MAX_IDS varor. */
export interface DecorateGroup {
  storeId: string;
  items: DecorateItem[];
}

/** Inställningar till den injicerade funktionen. */
export interface DecorateRunOptions {
  maxConcurrent: number;
  minGapMs: number;
}

// ─── Utdata från den injicerade funktionen (rå data) ─────────────────────────

/** En kampanj så som ICA beskriver den. */
export interface RawPromotion {
  /** Text, t.ex. "3 för 45 kr", "20 kr/st", "2 för 23 kr -- Max 1 erbj/hushåll" */
  description: string;
  /** Antal som krävs för kampanjen; saknas ibland i svaret */
  requiredQty?: number;
}

/** En produkt ur svaret, med bara de fält som prisberäkningen använder. */
export interface RawDecoratedProduct {
  productId: string;
  retailerProductId?: string;
  name?: string;
  /** price.amount (hyllpris) som text */
  regular?: string;
  /** price.current.amount (aktuellt pris efter enstaka kampanj) som text */
  current?: string;
  available: boolean;
  promotions: RawPromotion[];
}

/** Resultatet av ETT decorate-anrop. */
export interface DecorateCallResult {
  /** Index i listan med grupper som skickades in */
  groupIndex: number;
  storeId: string;
  /** Rå HTTP-status (0 = inget giltigt svar) */
  status: number;
  /** Starttid (ms) för anropet */
  at: number;
  /** Produkterna i svaret (tom om anropet inte lyckades) */
  products: RawDecoratedProduct[];
  retryAfterRaw?: string;
  waf?: string;
  /**
   * 403 med `ecom-csrf-failure: true`: sidans CSRF-token gäller inte längre. Det är
   * INTE en spärr utan betyder att ICA-fliken behöver laddas om.
   */
  csrfFailure?: boolean;
}

/** Svaret från den injicerade funktionen. */
export interface DecorateRunResult {
  calls: DecorateCallResult[];
  /** Ingen CSRF-token fanns i sidan (fliken är inte en inloggad ICA-sida) – inga anrop gjordes */
  tokenMissing: boolean;
}

// ─── Planering ───────────────────────────────────────────────────────────────

/**
 * Delar upp varorna per butik i anrop om högst `maxIds`. Butikerna behåller sin
 * ordning (en butik färdigställs innan nästa börjar), så en avbruten körning ger
 * hela butiker och inte spridda hål.
 */
export function planDecorateGroups(
  stores: ReadonlyArray<{ storeId: string; items: readonly DecorateItem[] }>,
  maxIds: number = DECORATE_MAX_IDS
): DecorateGroup[] {
  const size = Math.max(1, Math.floor(maxIds));
  const groups: DecorateGroup[] = [];
  for (const s of stores) {
    for (let i = 0; i < s.items.length; i += size) {
      groups.push({ storeId: s.storeId, items: s.items.slice(i, i + size) });
    }
  }
  return groups;
}

// ─── Prisberäkning ───────────────────────────────────────────────────────────

/** Tolkat resultat för en vara i en butik och ett visst antal. Ren data (kan cachas). */
export interface DecoratedPrice {
  retailerProductId?: string;
  name?: string;
  /** Hyllpris */
  regular: number | null;
  /** Aktuellt pris efter enstaka kampanj (price.current) */
  current: number | null;
  /** Lägsta enhetspris för det här antalet, kampanjer inräknade */
  price: number | null;
  available: boolean;
  /** Satt bara om antalet överstiger hushållsgränsen för kampanjen */
  maxDealUnits?: number;
  lookup: LookupStatus;
}

function parseAmount(v: string | undefined): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = parseFloat(v.replace(",", "."));
  return isFinite(n) && n >= 0 ? n : null;
}

/**
 * Räknar ut enhetspriset ur ett råsvar. Samma regler som den tidigare söktolkningen:
 *   • lägsta av hyllpris och aktuellt pris,
 *   • "N för X kr": gäller bara om antalet i korgen når kravet; enhetspris X/N,
 *   • "X kr/st": gäller alltid,
 *   • "Max N erbj/hushåll" begränsar antalet enheter som får kampanjpriset.
 * `requiredQty` saknas ibland i svaret – då används N ur texten.
 */
export function priceFromDecorated(raw: RawDecoratedProduct, quantity: number): DecoratedPrice {
  const regular = parseAmount(raw.regular);
  const current = parseAmount(raw.current);
  let price: number | null = regular;
  if (current !== null) price = price !== null ? Math.min(price, current) : current;

  let maxDealUnits: number | undefined;

  for (const promo of raw.promotions ?? []) {
    const desc = promo.description ?? "";

    const multi = desc.match(/(\d+)\s+f\u00f6r\s+([\d,.]+)\s*kr/i);
    if (multi) {
      const groupSize = parseInt(multi[1], 10);
      const groupTotal = parseAmount(multi[2]);
      const required = promo.requiredQty && promo.requiredQty > 0 ? promo.requiredQty : groupSize;
      if (groupSize > 0 && groupTotal !== null && groupTotal > 0 && quantity >= required) {
        const perUnit = groupTotal / groupSize;
        if (price === null || perUnit < price) price = perUnit;
        const cap = desc.match(/max\s+(\d+)\s+erbj/i);
        if (cap) {
          const activations = parseInt(cap[1], 10);
          if (activations > 0) {
            const capUnits = groupSize * activations;
            if (maxDealUnits === undefined || capUnits < maxDealUnits) maxDealUnits = capUnits;
          }
        }
      }
    }

    const single = desc.match(/([\d,.]+)\s*kr\s*\/\s*st/i);
    if (single) {
      const unit = parseAmount(single[1]);
      if (unit !== null && unit > 0 && (price === null || unit < price)) price = unit;
    }
  }

  const available = raw.available === true && price !== null;
  return {
    ...(raw.retailerProductId ? { retailerProductId: raw.retailerProductId } : {}),
    ...(raw.name ? { name: raw.name } : {}),
    regular,
    current,
    price,
    available,
    // Bara när antalet faktiskt överstiger gränsen (buildStorePrice räknar då en blandad summa).
    ...(maxDealUnits !== undefined && quantity > maxDealUnits ? { maxDealUnits } : {}),
    // Finns i svaret men går inte att köpa = "saknas" i den här butiken.
    lookup: available ? "found" : "no_match",
  };
}

/** Resultat för en vara som inte fanns i svaret alls (butiken säljer den inte). */
export function missingDecorated(): DecoratedPrice {
  return { regular: null, current: null, price: null, available: false, lookup: "no_match" };
}

/** Resultat för en vara vars anrop spärrades eller misslyckades (vi vet inte om den finns). */
export function unverifiedDecorated(lookup: "blocked" | "error"): DecoratedPrice {
  return { regular: null, current: null, price: null, available: false, lookup };
}

/**
 * Bygger en Product ur ett tolkat svar, så att buildStorePrice kan återanvändas
 * oförändrat (hyllpris i price.amount, aktuellt pris i price.current).
 * Returnerar null om varan saknas/saknar id eller pris.
 */
export function toStoreProduct(
  productId: string,
  fallbackRetailerProductId: string | undefined,
  d: DecoratedPrice
): Product | null {
  const rid = d.retailerProductId ?? fallbackRetailerProductId;
  if (!d.available || !rid) return null;
  const base = d.regular ?? d.current ?? d.price;
  if (base === null) return null;
  return {
    productId,
    retailerProductId: rid,
    name: d.name ?? "",
    price: {
      amount: String(base),
      currency: "SEK",
      ...(d.current !== null ? { current: { amount: String(d.current) } } : {}),
    },
  };
}
