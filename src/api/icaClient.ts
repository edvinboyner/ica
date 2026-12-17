import type {
  StoreResponse,
  CartResponse,
  ProductPagesResponse,
  Store,
  CartItem,
  Product,
} from "./types";
import {
  isBlockedStatus,
  NO_RESPONSE_STATUS,
  parseRetryAfter,
  type CallKind,
  type CallRecorder,
} from "./callLog";
import { BudgetPausedError, type CallBudget } from "./callBudget";

/**
 * Det varje ICA-anrop behöver: loggning och (valfritt) den gemensamma budgeten.
 * Båda är valfria så att funktioner kan anropas utan dem (t.ex. i tester).
 */
export interface ApiContext {
  recorder?: CallRecorder;
  budget?: CallBudget;
}

const STORE_API_BASE = "https://handla.ica.se/api";
const SHOP_API_BASE = "https://handlaprivatkund.ica.se/stores";

/**
 * HTTP-fel med statuskod, så att anroparen kan skilja "spärrad" från "ej inloggad".
 * Meddelandet är fortfarande en sträng som popupens humanizeError känner igen.
 */
export class IcaHttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "IcaHttpError";
  }
}

/**
 * Gemensam fetch-wrapper. Varje anrop går först via budgeten (kan kasta
 * BudgetPausedError vid paus) och loggas sedan – även misslyckade.
 *   401            → NOT_LOGGED_IN
 *   429 / 403 / 405 / 202 → BLOCKED_HTTP_<status> (öppnar budgetens spärrbrytare)
 *   övrigt !ok      → HTTP <status>
 */
async function apiFetch<T>(
  url: string,
  kind: CallKind,
  ctx?: ApiContext
): Promise<T> {
  await ctx?.budget?.acquire(kind);
  const at = Date.now();
  let res: Response;
  try {
    res = await fetch(url, {
      credentials: "include",
      headers: { Accept: "application/json" },
    });
  } catch (err) {
    ctx?.recorder?.record({ kind, status: NO_RESPONSE_STATUS, at });
    await ctx?.budget?.report(NO_RESPONSE_STATUS);
    throw err;
  }
  const retryAfterSec = parseRetryAfter(res.headers?.get("retry-after"));
  const waf = res.headers?.get("x-amzn-waf-action") ?? undefined;
  ctx?.recorder?.record({
    kind,
    status: res.status,
    at,
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
    ...(waf ? { waf } : {}),
  });
  await ctx?.budget?.report(res.status, retryAfterSec);
  if (res.status === 401) throw new IcaHttpError(401, "NOT_LOGGED_IN");
  if (isBlockedStatus(res.status)) {
    throw new IcaHttpError(res.status, `BLOCKED_HTTP_${res.status}`);
  }
  if (!res.ok) throw new IcaHttpError(res.status, `HTTP ${res.status}: ${url}`);
  return res.json() as Promise<T>;
}

export async function fetchStoresForZip(
  zipCode: string,
  ctx?: ApiContext
): Promise<Store[]> {
  const url = `${STORE_API_BASE}/store/v1?zip=${zipCode}&customerType=B2C`;
  const data = await apiFetch<StoreResponse>(url, "stores", ctx);
  return data.forHomeDelivery.filter((s) => s.deliveryMethods.includes("HOME_DELIVERY"));
}

/** Resultat av en sortimentshämtning, med antal misslyckade delanrop. */
export interface StoreCatalogue {
  products: Product[];
  /** 0–2: hur många av de två anropen (web/lihp) som misslyckades */
  failedCalls: number;
  /** Hur många unika varor tag=lihp tillförde utöver tag=web (avgör om det anropet behövs) */
  lihpAdded: number;
}

/**
 * Fetch the product catalogue for a store using two parallel requests (tag=web + tag=lihp).
 * The endpoint always returns the same ~300 handpicked products regardless of offset/pagination,
 * so we run both tags in parallel and deduplicate on retailerProductId (~309 unique products).
 *
 * Beteende oförändrat: ett misslyckat anrop ger fortfarande en tom lista för den taggen.
 * Skillnaden är att misslyckandet nu räknas i `failedCalls` i stället för att försvinna,
 * så att en butik med helt tomt sortiment (t.ex. pga spärr) kan flaggas.
 */
export async function fetchStoreCatalogue(
  storeId: string,
  ctx?: ApiContext
): Promise<StoreCatalogue> {
  const base =
    `${SHOP_API_BASE}/${storeId}/api/webproductpagews/v5/product-pages?limit=300&offset=0`;
  // En paus från budgeten får INTE sväljas som ett vanligt fel – då skulle butiken
  // se ut att sakna allt. Övriga fel ger som förut en tom lista för den taggen.
  const tolerate = (e: unknown): null => {
    if (e instanceof BudgetPausedError) throw e;
    return null;
  };
  const [r1, r2] = await Promise.all([
    apiFetch<ProductPagesResponse>(`${base}&tag=web`, "catalogue", ctx).catch(tolerate),
    apiFetch<ProductPagesResponse>(`${base}&tag=lihp`, "catalogue", ctx).catch(tolerate),
  ]);

  const seen = new Set<string>();
  const products: Product[] = [];
  let lihpAdded = 0;
  for (const [idx, data] of [r1, r2].entries()) {
    for (const g of data?.productGroups ?? []) {
      for (const pw of g.products ?? []) {
        if (!pw.product) continue;
        const key = pw.product.retailerProductId ?? pw.product.productId;
        if (!seen.has(key)) {
          seen.add(key);
          products.push(pw.product);
          if (idx === 1) lihpAdded += 1;
        }
      }
    }
  }
  return { products, failedCalls: [r1, r2].filter((r) => r === null).length, lihpAdded };
}

/** Bakåtkompatibel wrapper som bara returnerar produkterna. */
export async function fetchAllProductsForStore(
  storeId: string,
  ctx?: ApiContext
): Promise<Product[]> {
  return (await fetchStoreCatalogue(storeId, ctx)).products;
}

export interface FetchCartOptions {
  /**
   * Hämta sortimentet för att fylla i namn och retailerProductId (2 extra anrop).
   * Korgkontrollen i popupen behöver bara productId + antal och sätter detta till false.
   */
  enrich?: boolean;
  /** Hur sortimentet hämtas (så att körningen kan återanvända det för källbutiken). */
  loadCatalogue?: (storeId: string) => Promise<Product[]>;
}

export async function fetchActiveCart(
  storeId: string,
  ctx?: ApiContext,
  options: FetchCartOptions = {}
): Promise<CartItem[]> {
  const { enrich = true, loadCatalogue } = options;
  const url = `${SHOP_API_BASE}/${storeId}/api/cart/v1/carts/active`;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = await apiFetch<any>(url, "cart", ctx);

  // Cart API returns only productId + quantity — no names.
  // Some ICA API versions nest product details under item.product; try both.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const items: CartItem[] = (data.items ?? []).map((i: any) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const nested: any = i.product ?? i.catalogItem ?? {};
    return {
      productId: i.productId ?? nested.productId,
      retailerProductId: i.retailerProductId ?? nested.retailerProductId ?? i.ean ?? nested.ean,
      name: i.name ?? nested.name ?? i.productName ?? nested.productName,
      quantity: typeof i.quantity === "object" ? (i.quantity.quantityInBasket ?? 1) : (i.quantity ?? 1),
      price: i.price ?? nested.price,
      finalPrice: i.finalPrice ?? nested.finalPrice,
    };
  });

  if (!enrich) return items;

  // Enrich with name + retailerProductId from the full product catalogue
  try {
    const allProducts = loadCatalogue
      ? await loadCatalogue(storeId)
      : await fetchAllProductsForStore(storeId, ctx);
    const productMap = new Map<string, Product>();
    for (const p of allProducts) productMap.set(p.productId, p);
    for (const item of items) {
      const p = productMap.get(item.productId);
      if (p) {
        item.name = p.name;
        item.retailerProductId = p.retailerProductId;
      }
    }
  } catch {
    // best-effort — items will fall back to UUID display
  }

  return items;
}
