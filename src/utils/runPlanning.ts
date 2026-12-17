/**
 * Rena hjälpfunktioner som minskar antalet anrop i en jämförelse.
 * Inga chrome.*- eller fetch-anrop här, så allt går att enhetstesta.
 */
import type { Store } from "../api/types";

// ─── Butiksurval (tillfällig begränsning tills riktigt butiksval finns) ──────

/**
 * Högsta antal butiker (inkl. hemmabutiken) som jämförs i en körning. Högt satt:
 * priscachen gör att bara det som saknas hämtas, och budgeten sprider ut anropen.
 */
export const MAX_STORES_PER_RUN = 200;

/**
 * Rangordning efter butikstyp. OBS: en HEURISTIK, ej verifierad mot verkliga
 * priser – den ger bara en stabil och förutsägbar ordning tills användaren kan
 * välja butiker själv.
 */
const FORMAT_RANK: Record<string, number> = { maxi: 0, kvantum: 1, supermarket: 2, nara: 3 };

function formatRank(store: Store): number {
  return FORMAT_RANK[store.storeFormat?.toLowerCase()] ?? 4;
}

export interface StoreSelection {
  /** Butikerna som jämförs, hemmabutiken först om den finns i listan */
  selected: Store[];
  /** Antal butiker som fanns men inte jämförs i den här körningen */
  skipped: number;
}

/**
 * Väljer högst `max` butiker. Hemmabutiken (om den ingår i listan) tas alltid med
 * och hamnar först.
 *
 * Övriga ordnas efter `ranking` (butik-id, billigast först, från förra jämförelsen) så att
 * de mest lovande butikerna hämtas först och delresultatet blir användbart tidigt. Butiker
 * utan plats i rankingen kommer efteråt, sorterade efter butikstyp och namn – alltså
 * deterministiskt mellan körningar.
 */
export function selectStores(
  stores: readonly Store[],
  homeStoreId: string | null,
  max: number = MAX_STORES_PER_RUN,
  ranking: readonly string[] = []
): StoreSelection {
  const limit = Math.max(1, max);
  const home = homeStoreId ? stores.find((s) => s.accountId === homeStoreId) : undefined;
  const rankOf = new Map(ranking.map((id, i) => [id, i]));
  const others = stores
    .filter((s) => s !== home)
    .sort((a, b) => {
      const ra = rankOf.get(a.accountId);
      const rb = rankOf.get(b.accountId);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1; // rankade butiker före orankade
      if (rb !== undefined) return 1;
      return (
        formatRank(a) - formatRank(b) ||
        a.name.localeCompare(b.name, "sv") ||
        a.accountId.localeCompare(b.accountId)
      );
    });
  const selected = [...(home ? [home] : []), ...others].slice(0, limit);
  return { selected, skipped: stores.length - selected.length };
}

// ─── Sökningar som kan dela ett anrop ────────────────────────────────────────

/** En vara som behöver slås upp i en butik. */
export interface SearchJob {
  storeId: string;
  productName: string;
  retailerProductId: string;
  quantity: number;
  /** Pris × antal i hemmabutiken – används för att slå upp de dyraste varorna först */
  value?: number;
}

/** En vara i en sökgrupp. */
export interface SearchItem {
  retailerProductId: string;
  quantity: number;
}

/**
 * Ett enda sökanrop (butik + sökfras) som besvarar flera varor på en gång.
 * Skickas till den injicerade funktionen i sidans MAIN world, så den måste vara
 * ren data (serialiserbar).
 */
export interface SearchGroup {
  storeId: string;
  query: string;
  items: SearchItem[];
}

/** Resultat per vara från den injicerade sökfunktionen (ren data). */
export interface SearchItemResult {
  storeId: string;
  retailerProductId: string;
  price: number | null;
  available: boolean;
  maxDealUnits?: number;
  /** Rå HTTP-status (0 = inget giltigt svar, t.ex. nätverksfel eller oläsbar body) */
  status: number;
  /** Hittades varan i svaret? (false vid 200 utan träff = varan saknas) */
  matched: boolean;
  /** Starttid (ms) för anropet, 0 om inget anrop gjordes (t.ex. avbrutet efter spärr) */
  at: number;
  /** True för varor som delade ett redan räknat anrop – ska inte räknas som eget anrop */
  sharedCall: boolean;
  /** Rå Retry-After-header, om ICA skickade en */
  retryAfterRaw?: string;
  /** Värdet i x-amzn-waf-action, om det fanns */
  waf?: string;
}

/** Inställningar till den injicerade funktionen (hämtas från budgetens konfiguration). */
export interface SearchRunOptions {
  maxConcurrent: number;
  minGapMs: number;
}

/**
 * Sökfras för en vara: de två första orden som börjar med en bokstav. Samma regel
 * som tidigare (orden "450g", "33cl" och "1-pack" filtreras bort).
 */
export function searchQueryFor(productName: string): string {
  const parts = productName.split(/\s+/).filter((w) => /^[a-zA-ZåäöÅÄÖ]/.test(w));
  return parts.slice(0, 2).join(" ") || productName;
}

/**
 * Slår ihop varor i samma butik som ger samma sökfras till ETT anrop. URL:en blir
 * identisk, så svaret är detsamma – varje vara matchas mot samma svar.
 *
 * Ordning: butikerna i den ordning de först förekommer (en butik färdigställs
 * innan nästa börjar, så en avbruten körning ger hela butiker och inte spridda
 * hål), och inom en butik de dyraste varorna först.
 */
export function groupSearchJobs(jobs: readonly SearchJob[]): SearchGroup[] {
  const storeOrder: string[] = [];
  for (const j of jobs) if (!storeOrder.includes(j.storeId)) storeOrder.push(j.storeId);

  const groups: SearchGroup[] = [];
  for (const storeId of storeOrder) {
    const byQuery = new Map<string, SearchGroup>();
    const storeJobs = jobs
      .filter((j) => j.storeId === storeId)
      .map((j, i) => ({ j, i }))
      .sort((a, b) => (b.j.value ?? 0) - (a.j.value ?? 0) || a.i - b.i)
      .map(({ j }) => j);

    for (const job of storeJobs) {
      const query = searchQueryFor(job.productName);
      let group = byQuery.get(query);
      if (!group) {
        group = { storeId, query, items: [] };
        byQuery.set(query, group);
        groups.push(group);
      }
      group.items.push({ retailerProductId: job.retailerProductId, quantity: job.quantity });
    }
  }
  return groups;
}
