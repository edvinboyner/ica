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
  type CallKind,
  type CallRecorder,
} from "./callLog";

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
 * Gemensam fetch-wrapper. Varje anrop – även misslyckade – loggas i `recorder`.
 *   401            → NOT_LOGGED_IN
 *   429 / 403 / 202 → BLOCKED_HTTP_<status> (tidigare: 403 → NOT_LOGGED_IN, 202 → json()-fel)
 *   övrigt !ok      → HTTP <status>
 */
async function apiFetch<T>(
  url: string,
  kind: CallKind,
  recorder?: CallRecorder
): Promise<T> {
  const at = Date.now();
  let res: Response;
  try {
    res = await fetch(url, {
      credentials: "include",
      headers: { Accept: "application/json" },
    });
  } catch (err) {
    recorder?.record({ kind, status: NO_RESPONSE_STATUS, at });
    throw err;
  }
  recorder?.record({ kind, status: res.status, at });
  if (res.status === 401) throw new IcaHttpError(401, "NOT_LOGGED_IN");
  if (isBlockedStatus(res.status)) {
    throw new IcaHttpError(res.status, `BLOCKED_HTTP_${res.status}`);
  }
  if (!res.ok) throw new IcaHttpError(res.status, `HTTP ${res.status}: ${url}`);
  return res.json() as Promise<T>;
}

export async function fetchStoresForZip(
  zipCode: string,
  recorder?: CallRecorder
): Promise<Store[]> {
  const url = `${STORE_API_BASE}/store/v1?zip=${zipCode}&customerType=B2C`;
  const data = await apiFetch<StoreResponse>(url, "stores", recorder);
  return data.forHomeDelivery.filter((s) => s.deliveryMethods.includes("HOME_DELIVERY"));
}

/** Resultat av en sortimentshämtning, med antal misslyckade delanrop. */
export interface StoreCatalogue {
  products: Product[];
  /** 0–2: hur många av de två anropen (web/lihp) som misslyckades */
  failedCalls: number;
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
  recorder?: CallRecorder
): Promise<StoreCatalogue> {
  const base =
    `${SHOP_API_BASE}/${storeId}/api/webproductpagews/v5/product-pages?limit=300&offset=0`;
  const [r1, r2] = await Promise.all([
    apiFetch<ProductPagesResponse>(`${base}&tag=web`, "catalogue", recorder).catch(() => null),
    apiFetch<ProductPagesResponse>(`${base}&tag=lihp`, "catalogue", recorder).catch(() => null),
  ]);

  const seen = new Set<string>();
  const products: Product[] = [];
  for (const data of [r1, r2]) {
    for (const g of data?.productGroups ?? []) {
      for (const pw of g.products ?? []) {
        if (!pw.product) continue;
        const key = pw.product.retailerProductId ?? pw.product.productId;
        if (!seen.has(key)) {
          seen.add(key);
          products.push(pw.product);
        }
      }
    }
  }
  return { products, failedCalls: [r1, r2].filter((r) => r === null).length };
}

/** Bakåtkompatibel wrapper som bara returnerar produkterna. */
export async function fetchAllProductsForStore(
  storeId: string,
  recorder?: CallRecorder
): Promise<Product[]> {
  return (await fetchStoreCatalogue(storeId, recorder)).products;
}

export async function fetchActiveCart(
  storeId: string,
  recorder?: CallRecorder
): Promise<CartItem[]> {
  const url = `${SHOP_API_BASE}/${storeId}/api/cart/v1/carts/active`;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = await apiFetch<any>(url, "cart", recorder);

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

  // Enrich with name + retailerProductId from the full product catalogue
  try {
    const allProducts = await fetchAllProductsForStore(storeId, recorder);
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
