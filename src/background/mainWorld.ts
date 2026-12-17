/**
 * Funktioner som injiceras i ICA-sidans MAIN world via chrome.scripting.executeScript.
 *
 * VIKTIGT: Chrome serialiserar varje funktion med .toString() och kör den i sidan.
 * De får därför INTE referera till något värde i den här modulen eller importerat
 * (importerade TYPER är OK – de försvinner vid bygget). Håll dem självständiga.
 *
 * Filen har inga chrome.*-beroenden, så logiken kan enhetstestas med en mockad fetch.
 */
import type { SearchGroup, SearchItemResult, SearchRunOptions } from "../utils/runPlanning";
import type {
  DecorateCallResult,
  DecorateGroup,
  DecorateRunOptions,
  DecorateRunResult,
  RawDecoratedProduct,
} from "../utils/decorate";

/**
 * Self-contained function injected via chrome.scripting.executeScript world:"MAIN".
 * Must not reference any module-level variables — Chrome serialises it via .toString().
 * (Importerade TYPER är OK – de försvinner vid bygget – men inga värden.)
 *
 * Replaces the old iframe approach: instead of loading full SPA pages we call
 * ICA's v6 search endpoint directly via fetch(). Running in MAIN world means
 * the request is same-origin with session cookies → no WAF issues, no DOM work.
 *
 * Endpoint: /stores/{id}/api/webproductpagews/v6/product-pages/search
 * Returns `decoratedProducts` with a `promotions` array that includes stammis /
 * multi-buy deals ("2 för 135 kr", "6 för 20 kr" etc.).
 *
 * Varje GRUPP är ett enda anrop (butik + sökfras) som kan besvara flera varor.
 * Tempot är lågt och jämnt: högst `maxConcurrent` samtidiga och minst `minGapMs`
 * mellan två anropsstarter. Vid första spärren (429/403/405/202) startas inga fler
 * anrop – resterande grupper får `at: 0` och räknas som "ej kontrollerade".
 */
export async function iframeLookupInMainWorld(
  groups: SearchGroup[],
  options: SearchRunOptions
): Promise<SearchItemResult[]> {
  // Flat resultatlista i samma ordning som grupperna/varorna.
  const results: SearchItemResult[] = [];
  const offsets: number[] = [];
  for (const g of groups) {
    offsets.push(results.length);
    g.items.forEach((item, idx) => {
      results.push({
        storeId: g.storeId,
        retailerProductId: item.retailerProductId,
        price: null,
        available: false,
        status: 0,
        matched: false,
        at: 0,
        sharedCall: idx > 0, // bara den första varan i gruppen "äger" anropet
      });
    });
  }

  let nextGroup = 0;
  let nextStartAt = 0; // jämnt tempo: tidigaste tillåtna starttid för nästa anrop
  let stopped = false; // sätts vid första spärren

  async function worker() {
    while (!stopped) {
      const gi = nextGroup++;
      if (gi >= groups.length) break;
      const group = groups[gi];
      const base = offsets[gi];
      try {
        // Jämnt tempo mellan anropsstarter (JS är entrådat, så detta är race-fritt).
        const nowMs = Date.now();
        const startAt = Math.max(nowMs, nextStartAt);
        nextStartAt = startAt + options.minGapMs;
        if (startAt > nowMs) await new Promise((r) => setTimeout(r, startAt - nowMs));
        if (stopped) break; // en spärr kom medan vi väntade

        const url =
          `/stores/${group.storeId}/api/webproductpagews/v6/product-pages/search` +
          `?q=${encodeURIComponent(group.query)}&maxPageSize=30&maxProductsToDecorate=30&tag=web`;
        const startedAt = Date.now();
        for (let k = 0; k < group.items.length; k++) results[base + k].at = startedAt;

        const resp = await fetch(url, { credentials: "include" });
        // Spara statusen direkt – även för misslyckade svar – så att "spärrad"
        // (429/403/405/202) kan skiljas från "varan saknas" (200 utan träff).
        const retryAfterRaw = resp.headers.get("retry-after") ?? undefined;
        const waf = resp.headers.get("x-amzn-waf-action") ?? undefined;
        for (let k = 0; k < group.items.length; k++) {
          const r = results[base + k];
          r.status = resp.status;
          if (retryAfterRaw) r.retryAfterRaw = retryAfterRaw;
          if (waf) r.waf = waf;
        }
        // Samma lista som BLOCKED_STATUSES i callLog.ts (kan inte importeras hit).
        if (
          resp.status === 429 ||
          resp.status === 403 ||
          resp.status === 405 ||
          resp.status === 202
        ) {
          stopped = true;
          break;
        }
        if (!resp.ok) continue;

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let data: any;
        try {
          data = await resp.json();
        } catch {
          // 200 med oläsbar body: inget giltigt svar → status 0 (utfall: fel)
          for (let k = 0; k < group.items.length; k++) results[base + k].status = 0;
          continue;
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const products: any[] = (data.productGroups ?? []).flatMap(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (g: any) => g.decoratedProducts ?? g.products ?? []
        );

        // Varje vara i gruppen matchas mot samma svar.
        for (let k = 0; k < group.items.length; k++) {
          const item = group.items[k];
          const r = results[base + k];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const match: any = products.find(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (p: any) => p.retailerProductId === item.retailerProductId
          );
          if (!match) continue; // 200 utan träff: status 200 + matched=false → "saknas"
          r.matched = true;

          // Take the lower of price.amount (regular shelf) and price.current.amount
          // (active campaign price), if both are present in the v6 response.
          // price.current.amount captures single-item stammispriser ("20 kr/st") for
          // products not in the bulk catalogue — where Math.min(catalog, fetch)
          // cannot help since catalogPrice would be null.
          const regularRaw: string = match.price?.amount ?? "";
          const currentRaw: string = match.price?.current?.amount ?? "";
          const regularAmount = parseFloat(regularRaw);
          const currentAmount = parseFloat(currentRaw);
          let price: number | null =
            isFinite(regularAmount) && regularAmount >= 0 ? regularAmount : null;
          if (isFinite(currentAmount) && currentAmount >= 0) {
            price = price !== null ? Math.min(price, currentAmount) : currentAmount;
          }

          // Track the lowest household-capped deal unit cap seen across all promotions.
          // buildStorePrice will use this (together with the bulk-catalog shelf price)
          // to compute the correct blended total for quantities that exceed the cap.
          let maxDealUnits: number | undefined = undefined;

          // Check promotions for deals. Two formats handled:
          //   "N för X kr"  — multi-buy stammis/campaigns ("2 för 135 kr")
          //   "X kr/st"     — single-unit named campaigns ("20 kr/st", "54,90 kr/st")
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          for (const promo of (match.promotions ?? []) as any[]) {
            const desc: string = promo.description ?? "";
            const requiredQty: number = promo.requiredProductQuantity ?? 0;

            // "N för X kr" — only apply when cart quantity meets the group threshold
            if (requiredQty > 0 && item.quantity >= requiredQty) {
              const m = desc.match(/\d+\s+f\u00f6r\s+([\d,.]+)\s*kr/i);
              if (m) {
                const totalForGroup = parseFloat(m[1].replace(",", "."));
                if (isFinite(totalForGroup) && totalForGroup > 0) {
                  const dealPerUnit = totalForGroup / requiredQty;
                  if (price === null || dealPerUnit < price) price = dealPerUnit;

                  // Detect "Max N erbj/hushåll" household cap in the description.
                  // ICA embeds this only as text — there is no dedicated numeric field.
                  // Example: "2 för 23 kr -- Max 1 erbj/hushåll"
                  const capMatch = desc.match(/max\s+(\d+)\s+erbj/i);
                  if (capMatch) {
                    const maxActivations = parseInt(capMatch[1], 10);
                    if (maxActivations > 0) {
                      const capUnits = requiredQty * maxActivations;
                      // Keep the tightest cap if multiple promos apply
                      if (maxDealUnits === undefined || capUnits < maxDealUnits) {
                        maxDealUnits = capUnits;
                      }
                    }
                  }
                }
              }
            }

            // "X kr/st" — single-unit named campaign, always applicable
            const mPerUnit = desc.match(/([\d,.]+)\s*kr\s*\/\s*st/i);
            if (mPerUnit) {
              const unitPrice = parseFloat(mPerUnit[1].replace(",", "."));
              if (isFinite(unitPrice) && unitPrice > 0 && (price === null || unitPrice < price)) {
                price = unitPrice;
              }
            }
          }

          r.price = price;
          r.available = match.available === true && price !== null;
          // Only set when the quantity actually exceeds the household cap —
          // buildStorePrice uses this to compute the correct blended total.
          if (maxDealUnits !== undefined && item.quantity > maxDealUnits) {
            r.maxDealUnits = maxDealUnits;
          }
        }
      } catch {
        /* nätverksfel: fetch kastade, så status förblir 0 (utfall: fel) och
           varorna i gruppen lämnas som { price: null, available: false } */
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, options.maxConcurrent), groups.length) }, worker)
  );
  return results;
}

/**
 * Self-contained: reads name + retailerProductId for given productIds.
 *
 * Checks three Redux state paths in priority order:
 *   1. data.products.productEntities — ICA's SPA loads all cart-item product
 *      data here on init; covers most products.
 *   2. data.basket.items (+ common aliases) — the active cart in Redux state;
 *      contains retailerProductId for items not yet in productEntities
 *      (e.g. newly added items, non-standard catalog products).
 *   3. Fallback: returns null for both fields (will show as unavailable).
 */
export async function readProductEntitiesInMainWorld(
  productIds: string[],
  storeIdForSearch: string,
  /**
   * maxSearches: högsta antal fallback-sökningar (platser som budgeten reserverat).
   * minGapMs: minsta avstånd mellan två sökningar. Sökningarna körs en i taget och
   * avbryts vid första spärren (429/403/405/202).
   */
  options: { maxSearches: number; minGapMs: number }
): Promise<{
  entries: Array<{ productId: string; retailerProductId: string | null; name: string | null }>;
  /** Rå anropslogg för fallback-sökningarna (klassificeras i service workern) */
  calls: Array<{
    kind: "entity_lookup";
    status: number;
    at: number;
    retryAfterRaw?: string;
    waf?: string;
  }>;
}> {
  const calls: Array<{
    kind: "entity_lookup";
    status: number;
    at: number;
    retryAfterRaw?: string;
    waf?: string;
  }> = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = (window as any).__INITIAL_STATE__;

  // Path 1: productEntities (keyed by productId) — try several known Redux shapes
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const entities: Record<string, any> = Object.assign(
    {},
    state?.data?.products?.productEntities,
    state?.data?.products?.entities,
    state?.data?.productEntities,
    state?.productEntities
  );

  // Path 2: basket items — try several known Redux state shapes
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const basketItems: any[] =
    state?.data?.basket?.items ??
    state?.data?.cart?.items ??
    state?.basket?.items ??
    state?.cart?.items ??
    [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const basketMap = new Map<string, any>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const bi of basketItems as any[]) {
    const pid = bi.productId ?? bi.id;
    if (pid) basketMap.set(pid, bi);
  }

  const results = productIds.map((id) => {
    const entity = entities[id];
    const bi = basketMap.get(id);
    // Try several nested sub-objects basket items can use for product details
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const nested: any = bi?.product ?? bi?.productDetails ?? bi?.catalogItem ?? null;
    const retailerProductId =
      entity?.retailerProductId ??
      bi?.retailerProductId ??
      nested?.retailerProductId ??
      null;
    const name =
      entity?.name ??
      bi?.name ??
      nested?.name ??
      bi?.title ??
      null;
    return { productId: id, retailerProductId, name };
  });

  // Fallback: for items still without retailerProductId, search the current
  // store's v6 API using the productId as query. UUID-format productIds may not
  // be indexed, but article-number-format IDs sometimes are. Safe to try.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const unresolved = results.filter((r: any) => !r.retailerProductId);
  if (unresolved.length > 0 && storeIdForSearch && options.maxSearches > 0) {
    // En i taget med jämnt tempo (tidigare: alla samtidigt) och högst så många som
    // budgeten reserverat. Övriga lämnas olösta och visas som "kan inte jämföras".
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const r of unresolved.slice(0, options.maxSearches) as any[]) {
      const at = Date.now();
      let status = 0; // 0 = inget giltigt svar
      let retryAfterRaw: string | undefined;
      let waf: string | undefined;
      try {
        const url =
          `/stores/${storeIdForSearch}/api/webproductpagews/v6/product-pages/search` +
          `?q=${encodeURIComponent(r.productId)}&maxPageSize=5&tag=web`;
        const resp = await fetch(url, { credentials: "include" });
        status = resp.status;
        retryAfterRaw = resp.headers.get("retry-after") ?? undefined;
        waf = resp.headers.get("x-amzn-waf-action") ?? undefined;
        if (
          resp.status === 429 ||
          resp.status === 403 ||
          resp.status === 405 ||
          resp.status === 202
        ) {
          calls.push({
            kind: "entity_lookup",
            status,
            at,
            ...(retryAfterRaw ? { retryAfterRaw } : {}),
            ...(waf ? { waf } : {}),
          });
          break; // spärr: inga fler anrop
        }
        if (resp.ok) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const data: any = await resp.json();
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const products: any[] = (data.productGroups ?? []).flatMap(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (g: any) => g.decoratedProducts ?? g.products ?? []
          );
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const match = products.find((p: any) => p.productId === r.productId);
          if (match) {
            r.retailerProductId = match.retailerProductId ?? null;
            if (!r.name) r.name = match.name ?? null;
          }
        }
      } catch {
        /* ignore */
      }
      calls.push({
        kind: "entity_lookup",
        status,
        at,
        ...(retryAfterRaw ? { retryAfterRaw } : {}),
        ...(waf ? { waf } : {}),
      });
      await new Promise((res) => setTimeout(res, options.minGapMs));
    }
  }

  return { entries: results, calls };
}


/**
 * Self-contained (injiceras i sidans MAIN world – inga värden från modulen får
 * användas). Skickar ICA:s egen "decorate"-förfrågan, ETT anrop per grupp:
 *
 *   PUT /stores/{butik}/api/webproductpagews/v6/products   kropp: ["productId", …]
 *
 * Svaret ger butikens hyllpris, aktuellt pris och kampanjer för varje vara. Funktionen
 * returnerar bara RÅA fält; tolkningen sker i utils/decorate.ts där den kan testas.
 *
 * Huvuden som ICA:s sida själv skickar (utan dem svarar ICA 403 med
 * `ecom-csrf-failure: true`, vilket inte är en spärr):
 *   X-CSRF-TOKEN, ecom-request-source: web, ecom-request-source-version.
 * Token och version läses ur sidans tillstånd och loggas eller returneras aldrig.
 *
 * Tempot är jämnt: högst `maxConcurrent` samtidiga och minst `minGapMs` mellan två
 * anropsstarter. Vid första spärren (429/403/405/202) startas inga fler anrop.
 */
export async function decorateInMainWorld(
  groups: DecorateGroup[],
  options: DecorateRunOptions
): Promise<DecorateRunResult> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = (window as any).__INITIAL_STATE__;
  const csrf: string = state?.session?.csrf?.token ?? "";
  const version: string = state?.session?.metadata?.assetVersion ?? "";
  // Utan token skulle varje anrop få CSRF-fel – skicka inget alls.
  if (!csrf) return { calls: [], tokenMissing: true };

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-CSRF-TOKEN": csrf,
    "ecom-request-source": "web",
    ...(version ? { "ecom-request-source-version": version } : {}),
  };

  const calls: DecorateCallResult[] = [];
  let nextGroup = 0;
  let nextStartAt = 0; // jämnt tempo: tidigaste tillåtna starttid för nästa anrop
  let stopped = false; // sätts vid första spärren eller CSRF-fel

  async function worker() {
    while (!stopped) {
      const gi = nextGroup++;
      if (gi >= groups.length) break;
      const group = groups[gi];
      try {
        const nowMs = Date.now();
        const startAt = Math.max(nowMs, nextStartAt);
        nextStartAt = startAt + options.minGapMs;
        if (startAt > nowMs) await new Promise((r) => setTimeout(r, startAt - nowMs));
        if (stopped) break; // en spärr kom medan vi väntade

        const at = Date.now();
        const call: DecorateCallResult = {
          groupIndex: gi,
          storeId: group.storeId,
          status: 0, // 0 = inget giltigt svar (t.ex. nätverksfel)
          at,
          products: [],
        };
        calls.push(call);

        const resp = await fetch(`/stores/${group.storeId}/api/webproductpagews/v6/products`, {
          method: "PUT",
          credentials: "include",
          headers,
          body: JSON.stringify(group.items.map((i) => i.productId)),
        });
        call.status = resp.status;
        const retryAfterRaw = resp.headers.get("retry-after");
        if (retryAfterRaw) call.retryAfterRaw = retryAfterRaw;
        const waf = resp.headers.get("x-amzn-waf-action");
        if (waf) call.waf = waf;

        if (resp.status === 403 && resp.headers.get("ecom-csrf-failure") === "true") {
          call.csrfFailure = true;
          stopped = true;
          break;
        }
        // Samma lista som BLOCKED_STATUSES i callLog.ts (kan inte importeras hit).
        if (
          resp.status === 429 ||
          resp.status === 403 ||
          resp.status === 405 ||
          resp.status === 202
        ) {
          stopped = true;
          break;
        }
        if (!resp.ok) continue;

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let data: any;
        try {
          data = await resp.json();
        } catch {
          call.status = 0; // 200 med oläsbar body: inget giltigt svar
          continue;
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        call.products = ((data?.products ?? []) as any[])
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .filter((p: any) => p && typeof p.productId === "string")
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .map((p: any): RawDecoratedProduct => ({
            productId: p.productId,
            ...(p.retailerProductId ? { retailerProductId: String(p.retailerProductId) } : {}),
            ...(p.name ? { name: String(p.name) } : {}),
            ...(p.price?.amount !== undefined ? { regular: String(p.price.amount) } : {}),
            ...(p.price?.current?.amount !== undefined
              ? { current: String(p.price.current.amount) }
              : {}),
            available: p.available === true,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            promotions: ((p.promotions ?? []) as any[]).map((x: any) => ({
              description: String(x?.description ?? ""),
              ...(typeof x?.requiredProductQuantity === "number"
                ? { requiredQty: x.requiredProductQuantity }
                : {}),
            })),
          }));
      } catch {
        /* nätverksfel: fetch kastade, så anropets status förblir 0 (utfall: fel) */
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, options.maxConcurrent), groups.length) }, worker)
  );
  return { calls, tokenMissing: false };
}
