/**
 * Funktioner som injiceras i ICA-sidans MAIN world via chrome.scripting.executeScript.
 *
 * VIKTIGT: Chrome serialiserar varje funktion med .toString() och kör den i sidan.
 * De får därför INTE referera till något värde i den här modulen eller importerat
 * (importerade TYPER är OK – de försvinner vid bygget). Håll dem självständiga.
 *
 * Filen har inga chrome.*-beroenden, så logiken kan enhetstestas med en mockad fetch.
 */
import type {
  DecorateCallResult,
  DecorateGroup,
  DecorateRunOptions,
  DecorateRunResult,
  RawDecoratedProduct,
} from "../utils/decorate";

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
