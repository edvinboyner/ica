import type {
  StoreResponse,
  CartResponse,
  Store,
  CartItem,
} from "./types";
import {
  isBlockedStatus,
  NO_RESPONSE_STATUS,
  parseRetryAfter,
  type CallKind,
  type CallRecorder,
} from "./callLog";
import type { CallBudget } from "./callBudget";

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

export async function fetchActiveCart(
  storeId: string,
  ctx?: ApiContext
): Promise<CartItem[]> {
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

  return items;
}
