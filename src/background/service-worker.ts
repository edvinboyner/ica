import {
  fetchStoresForZip,
  fetchActiveCart,
  fetchStoreCatalogue,
  type ApiContext,
  type StoreCatalogue,
} from "../api/icaClient";
import {
  buildCallReport,
  countInWindow,
  createCallRecorder,
  lookupStatusFor,
  mergeCallLog,
  parseRetryAfter,
  type CallRecord,
  type CallRecorder,
  type CallReport,
  type LookupStatus,
  type RawCall,
} from "../api/callLog";
import {
  BudgetPausedError,
  DEFAULT_BUDGET_CONFIG,
  createCallBudget,
  type BudgetState,
  type CallBudget,
} from "../api/callBudget";
import { createPriceCache, searchKey, type CacheStorage, type CachedSearch } from "../api/priceCache";
import {
  MAX_STORES_PER_RUN,
  groupSearchJobs,
  selectStores,
  type SearchGroup,
  type SearchItemResult,
  type SearchJob,
  type SearchRunOptions,
} from "../utils/runPlanning";
import {
  iframeLookupInMainWorld,
  readProductEntitiesInMainWorld,
} from "./mainWorld";
import {
  buildProductMatches,
  buildStorePrice,
  buildComparisonResult,
  effectivePrice,
} from "../utils/priceComparison";
import type {
  StoredState,
  ComparisonResult,
  RebuildSessionState,
  ComparisonSessionCache,
  ComparisonProgressState,
  Product,
} from "../api/types";
import {
  fingerprintFromProductMatches,
  fingerprintFromCartItems,
} from "../utils/cartFingerprint";

// Clear any corrupted storeId that was saved as non-string
chrome.storage.local.get(["storeId"], (result) => {
  if (result.storeId !== undefined && typeof result.storeId !== "string") {
    chrome.storage.local.remove("storeId");
  }
});

// ─── State management ────────────────────────────────────────────────────────

/** Ask the active ICA tab's content script for its current storeId */
async function queryStoreIdFromTab(): Promise<string | null> {
  try {
    const tabs = await chrome.tabs.query({
      url: "https://handlaprivatkund.ica.se/*",
      active: true,
    });
    // Fall back to any ICA tab if none is active foreground
    const allTabs =
      tabs.length > 0
        ? tabs
        : await chrome.tabs.query({ url: "https://handlaprivatkund.ica.se/*" });

    for (const tab of allTabs) {
      if (!tab.id) continue;
      try {
        const resp = await chrome.tabs.sendMessage(tab.id, {
          type: "GET_INITIAL_STATE",
        });
        if (resp?.storeId) {
          // Persist for next time
          await saveState({ storeId: resp.storeId, regionId: resp.regionId ?? null });
          return resp.storeId as string;
        }
      } catch {
        // Tab not ready or no content script — try next
      }
    }
  } catch {
    // tabs API not available in some contexts
  }
  return null;
}

async function getStoredState(): Promise<StoredState> {
  return new Promise((resolve) => {
    chrome.storage.local.get(
      ["storeId", "regionId", "zipCode"],
      (result) => {
        const toStr = (v: unknown) =>
          typeof v === "string" && v.length > 0 ? v : null;
        resolve({
          storeId: toStr(result.storeId),
          regionId: toStr(result.regionId),
          zipCode: toStr(result.zipCode),
        });
      }
    );
  });
}

async function saveState(patch: Partial<StoredState>) {
  // Guard: only save string values to prevent [object Object] bugs
  const safe = Object.fromEntries(
    Object.entries(patch).filter(([, v]) => v === null || typeof v === "string")
  );
  return new Promise<void>((resolve) => {
    chrome.storage.local.set(safe, resolve);
  });
}

// ─── Direct search-API lookup (injected into MAIN world via chrome.scripting) ─

async function findIcaTabId(): Promise<number | null> {
  try {
    const tabs = await chrome.tabs.query({
      url: "https://handlaprivatkund.ica.se/*",
    });
    return tabs[0]?.id ?? null;
  } catch {
    return null;
  }
}

// ─── Fast cart rebuild (injected into MAIN world) ─────────────────────────────

/**
 * Self-contained — injected via chrome.scripting.executeScript world:"MAIN".
 * Calls ICA's apply-quantity API directly instead of simulating DOM clicks.
 * All items are sent in a single POST → rebuild completes in ~1 second.
 *
 * Auth: CSRF token + session cookies available in MAIN world (same-origin).
 * After success, navigates the tab to the target store so the user sees
 * their new cart immediately.
 */
async function applyCartInMainWorld(
  items: Array<{ productId: string; quantity: number; name: string }>,
  storeId: string,
  storeName: string
): Promise<void> {
  // Prevent concurrent runs (rapid double-clicks).
  if ((window as any).__icaCartRebuildActive) return;
  (window as any).__icaCartRebuildActive = true;

  function showOverlay(msg: string) {
    let el = document.getElementById("ica-rebuild-overlay");
    if (!el) {
      el = document.createElement("div");
      el.id = "ica-rebuild-overlay";
      el.style.cssText = [
        "position:fixed", "top:16px", "right:16px", "z-index:99999",
        "background:#1a5c2e", "color:#fff", "padding:12px 16px",
        "border-radius:8px", "font:14px/1.4 system-ui,sans-serif",
        "box-shadow:0 4px 12px rgba(0,0,0,.25)", "max-width:320px",
        "white-space:pre-line",
      ].join(";");
      document.body.appendChild(el);
    }
    el.textContent = msg;
  }

  function removeOverlay() {
    document.getElementById("ica-rebuild-overlay")?.remove();
  }

  function post(msg: object) {
    window.postMessage({ __icaExt: true, ...msg }, "*");
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = (window as any).__INITIAL_STATE__;
  const csrf: string = state?.session?.csrf?.token ?? "";
  const version: string = state?.session?.metadata?.assetVersion ?? "";

  post({ type: "REBUILD_STARTED", total: items.length, storeName });
  showOverlay(`Bygger varukorg hos ${storeName}…`);

  try {
    if (!csrf) {
      post({ type: "REBUILD_COMPLETE", added: 0, failed: items.length, failedItems: items.map((i) => i.name) });
      showOverlay("Saknar autentisering — besök handlaprivatkund.ica.se och logga in.");
      setTimeout(removeOverlay, 6000);
      return;
    }

    const apiHeaders = {
      "Content-Type": "application/json",
      "X-CSRF-TOKEN": csrf,
      "ecom-request-source": "web",
      ...(version ? { "ecom-request-source-version": version } : {}),
    };

    // ── Delta-based cart update ──────────────────────────────────────────────
    // ICA's apply-quantity is a delta/additive API: sending {quantity: N} adds N
    // to whatever is already in the cart — it does NOT set an absolute value.
    // Sending {quantity: 0} is therefore a no-op, not a removal.
    //
    // Strategy: read the current cart, compute the exact delta needed to reach
    // the desired final state, and send a single POST:
    //   • Items to remove     → quantity: -(currentQty)
    //   • Items to adjust     → quantity: newQty - currentQty
    //   • Brand-new items     → quantity: newQty   (currentQty = 0)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let payload: Array<{ productId: string; quantity: number }>;
    try {
      const cartResp = await fetch(
        `/stores/${storeId}/api/cart/v1/carts/active`,
        { credentials: "include", headers: { Accept: "application/json" } }
      );
      if (cartResp.ok) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const cartData: any = await cartResp.json();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const existingItems: any[] = cartData.items ?? [];

        // Build productId → current quantity map
        const currentQty = new Map<string, number>();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        for (const item of existingItems) {
          const qty =
            typeof item.quantity === "object"
              ? (item.quantity.quantityInBasket ?? 1)
              : (item.quantity ?? 1);
          currentQty.set(item.productId, qty);
        }

        const newProductIds = new Set(items.map((i) => i.productId));
        payload = [
          // Remove items that are in the cart but not in the new set
          ...Array.from(currentQty.entries())
            .filter(([id]) => !newProductIds.has(id))
            .map(([id, qty]) => ({ productId: id, quantity: -qty })),
          // Add / adjust items in the new set (skip if delta is zero)
          ...items
            .map((i) => ({
              productId: i.productId,
              quantity: i.quantity - (currentQty.get(i.productId) ?? 0),
            }))
            .filter((i) => i.quantity !== 0),
        ];
      } else {
        // Can't read the cart — assume empty and send full quantities
        payload = items.map((i) => ({ productId: i.productId, quantity: i.quantity }));
      }
    } catch {
      // Network error — assume empty cart
      payload = items.map((i) => ({ productId: i.productId, quantity: i.quantity }));
    }

    if (payload.length > 0) {
      const resp = await fetch(
        `/stores/${storeId}/api/cart/v1/carts/active/apply-quantity`,
        { method: "POST", credentials: "include", headers: apiHeaders, body: JSON.stringify(payload) }
      );
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    }

    post({ type: "REBUILD_COMPLETE", added: items.length, failed: 0, failedItems: [] });
    showOverlay(`✓ Varukorg skapad hos ${storeName}!`);
    setTimeout(removeOverlay, 3000);
    // Navigate tab to target store so the user sees their new cart
    setTimeout(() => { window.location.href = `/stores/${storeId}`; }, 800);

  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : "okänt fel";
    post({ type: "REBUILD_COMPLETE", added: 0, failed: items.length, failedItems: items.map((i) => i.name) });
    showOverlay(`Fel vid återskapning:\n${errMsg}`);
    setTimeout(removeOverlay, 8000);
  } finally {
    (window as any).__icaCartRebuildActive = false;
  }
}

// ─── Comparison logic ────────────────────────────────────────────────────────

/** Hur många sökanrop (grupper) som reserveras från budgeten åt gången. */
const SEARCH_BATCH_GROUPS = 15;
/** Högsta antal fallback-uppslag för varor utan retailerProductId per körning. */
const ENTITY_LOOKUP_CAP = 10;
/** Samtidiga sökningar i sidan (lågt – jämnt tempo i stället för bursts). */
const SEARCH_MAX_CONCURRENT = 2;

/** Sidoeffekter på rapporten som runComparison fyller på (läses i handlern). */
interface ComparisonDiagnostics {
  /** Butiker där båda sortimentsanropen misslyckades (de utesluts ur jämförelsen) */
  failedCatalogueStores: number;
  /** Butiker som jämfördes, av hur många som fanns */
  storesCompared: number;
  storesAvailable: number;
  /** Varusökningen hoppades över (ingen ICA-flik öppen) */
  searchSkipped: boolean;
  /** Tidpunkt då budgeten pausade körningen (spärr), annars null */
  pausedUntil: number | null;
  /** Antal VAROR där sökningen svarade 200 utan träff (saknas på riktigt) */
  noMatchItems: number;
  /** Totalt antal unika varor som tag=lihp tillförde (avgör om det anropet behövs) */
  lihpAdded: number;
}

function newDiagnostics(): ComparisonDiagnostics {
  return {
    failedCatalogueStores: 0,
    storesCompared: 0,
    storesAvailable: 0,
    searchSkipped: false,
    pausedUntil: null,
    noMatchItems: 0,
    lihpAdded: 0,
  };
}

async function runComparison(
  storeId: string,
  zipCode: string,
  recorder: CallRecorder,
  diagnostics: ComparisonDiagnostics
): Promise<ComparisonResult> {
  // Alla anrop loggas (recorder) och går via den gemensamma budgeten.
  const ctx: ApiContext = { recorder, budget };

  // Rensa utgångna cacheposter och nollställ räknaren för vad som kom från cachen.
  priceCache.resetUsage();
  await priceCache.prune().catch(() => undefined);

  // Ett sortiment hämtas högst en gång per körning: källbutiken behövs både för att
  // fylla i varunamn i korgen och som en av butikerna som jämförs.
  const catalogueMemo = new Map<string, Promise<StoreCatalogue>>();
  const getCatalogue = (id: string): Promise<StoreCatalogue> => {
    let p = catalogueMemo.get(id);
    if (!p) {
      p = (async () => {
        // Sparat sortiment (högst 12 h gammalt) ger inga anrop alls.
        const cached = await priceCache.getCatalogue(id).catch(() => null);
        if (cached) return cached;
        const fetched = await fetchStoreCatalogue(id, ctx);
        // Bara kompletta sortiment sparas; misslyckad sparning får aldrig stoppa körningen.
        await priceCache.putCatalogue(id, fetched).catch(() => undefined);
        return fetched;
      })();
      catalogueMemo.set(id, p);
    }
    return p;
  };

  /** Loggar råa anrop från injicerade skript och rapporterar dem till budgeten. */
  const ingest = async (
    calls: Array<RawCall & { retryAfterRaw?: string }>
  ): Promise<void> => {
    for (const c of calls) {
      const retryAfterSec = parseRetryAfter(c.retryAfterRaw);
      const { retryAfterRaw: _raw, ...rest } = c;
      recorder.record({ ...rest, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) });
      await budget.report(c.status, retryAfterSec);
    }
  };

  await persistComparisonProgress({
    status: "running",
    step: "cart",
    current: 0,
    total: 1,
    detail: "Hämtar varukorg…",
  });

  const cartItems = await fetchActiveCart(storeId, ctx, {
    loadCatalogue: async (id) => (await getCatalogue(id)).products,
  });
  if (!cartItems.length) {
    throw new Error("EMPTY_CART");
  }

  // Get tab ID early — reused for both productEntities enrichment and iframe fallback
  const icaTabId = await findIcaTabId();

  // Enrich items that didn't get retailerProductId from the 309 bulk products.
  // ICA's SPA loads ALL basket items' product data into __INITIAL_STATE__ productEntities
  // on init, so we can always read name + retailerProductId for any cart item from there.
  if (icaTabId !== null) {
    const unenrichedIds = cartItems
      .filter((i) => !i.retailerProductId)
      .map((i) => i.productId);
    if (unenrichedIds.length > 0) {
      // Reservera platser i budgeten innan något skickas; en paus hoppar över steget.
      let reserved = 0;
      try {
        reserved = await budget.acquireMany(
          "entity_lookup",
          Math.min(unenrichedIds.length, ENTITY_LOOKUP_CAP)
        );
      } catch (e) {
        if (!(e instanceof BudgetPausedError)) throw e;
        diagnostics.pausedUntil = e.until;
      }
      if (reserved > 0) {
        try {
          const injected = await chrome.scripting.executeScript({
            target: { tabId: icaTabId },
            world: "MAIN",
            func: readProductEntitiesInMainWorld,
            args: [
              unenrichedIds,
              storeId,
              { maxSearches: reserved, minGapMs: DEFAULT_BUDGET_CONFIG.minGapMs },
            ],
          });
          type EntityEntry = { productId: string; retailerProductId: string | null; name: string | null };
          const entityResult = injected[0]?.result as
            | { entries: EntityEntry[]; calls: Array<RawCall & { retryAfterRaw?: string }> }
            | undefined;
          const calls = entityResult?.calls ?? [];
          await budget.settle(reserved, calls.length); // lämna tillbaka oanvända platser
          await ingest(calls);
          for (const e of entityResult?.entries ?? []) {
            const item = cartItems.find((i) => i.productId === e.productId);
            if (item) {
              // Update retailerProductId and name independently — a product may
              // have a known name but still lack retailerProductId (or vice versa).
              if (e.retailerProductId) item.retailerProductId = e.retailerProductId;
              if (!item.name && e.name) item.name = e.name;
            }
          }
        } catch {
          // best-effort — items without retailerProductId fall back to "saknas"
          await budget.settle(reserved, 0).catch(() => undefined);
        }
      }
    }
  }

  await persistComparisonProgress({
    status: "running",
    step: "cart",
    current: 1,
    total: 1,
    detail: `${cartItems.length} varor i korgen`,
  });

  const productMatches = buildProductMatches(cartItems);

  await persistComparisonProgress({
    status: "running",
    step: "stores_list",
    current: 0,
    total: 1,
    detail: "Hämtar butiker för ditt postnummer…",
  });

  const allStores = await fetchStoresForZip(zipCode, ctx);
  if (!allStores.length) {
    throw new Error("NO_STORES");
  }

  // Alla butiker som levererar till postnumret jämförs. Hemmabutiken kommer först och
  // resten i fast ordning, så att en körning som pausas mitt i (budget eller spärr)
  // har hunnit klart med de första. Det som är hämtat sparas i cachen, så nästa körning
  // fortsätter där den förra slutade i stället för att börja om.
  const selection = selectStores(allStores, storeId, MAX_STORES_PER_RUN);
  const stores = selection.selected;
  diagnostics.storesAvailable = allStores.length;
  diagnostics.storesCompared = stores.length;

  await persistComparisonProgress({
    status: "running",
    step: "stores_list",
    current: 1,
    total: 1,
    detail: `${stores.length} av ${allStores.length} butiker valda`,
  });

  const n = stores.length;
  await persistComparisonProgress({
    status: "running",
    step: "store_catalogues",
    current: 0,
    total: n,
    detail: "Hämtar sortiment från varje butik…",
  });

  // Sortiment för varje vald butik. Anropen går via budgeten, som sprider ut dem.
  let bulkCompleted = 0;
  type BulkEntry = { store: (typeof stores)[number]; products: Product[] };
  const bulkSettled = await Promise.allSettled(
    stores.map(async (store): Promise<BulkEntry | null> => {
      const { products, failedCalls, lihpAdded } = await getCatalogue(store.accountId);
      diagnostics.lihpAdded += lihpAdded;
      bulkCompleted += 1;
      await persistComparisonProgress({
        status: "running",
        step: "store_catalogues",
        current: bulkCompleted,
        total: n,
        detail: "Hämtar priser…",
      });
      // Båda anropen misslyckades: butiken skulle se ut att sakna ALLT och dessutom
      // generera en sökning per vara (förstärker en spärr). Utesluts i stället.
      if (failedCalls === 2) {
        diagnostics.failedCatalogueStores += 1;
        return null;
      }
      return { store, products };
    })
  );

  for (const r of bulkSettled) {
    // Budgeten pausade (spärr) medan sortimentet hämtades – skilj det från vanliga fel.
    if (r.status === "rejected" && r.reason instanceof BudgetPausedError) {
      diagnostics.pausedUntil = r.reason.until;
    }
  }

  const storeBulkData: BulkEntry[] = bulkSettled
    .filter((r): r is PromiseFulfilledResult<BulkEntry | null> => r.status === "fulfilled")
    .map((r) => r.value)
    .filter((v): v is BulkEntry => v !== null);

  if (!storeBulkData.length) {
    // Säg som det är när orsaken är en spärr, i stället för ett allmänt datafel.
    const blocked = recorder.records().find((r) => r.outcome === "blocked");
    if (blocked) throw new Error(`BLOCKED_HTTP_${blocked.status}`);
    if (diagnostics.pausedUntil !== null) {
      throw new BudgetPausedError(diagnostics.pausedUntil, "blocked");
    }
    throw new Error("NO_STORE_DATA");
  }

  // Collect iframe jobs:
  //   1. Items NOT found in the store's bulk catalog (availability unknown)
  //   2. Items WITH a member/ICA-card discount (finalPrice < price in cart)
  //   3. Items where the bulk catalog price > the cart's actual price — this
  //      catches named campaign deals like "20 kr/st" where ICA's cart API
  //      returns the deal price directly as price.amount (no separate finalPrice),
  //      so hasMemberDiscount is never set, yet the v5 bulk catalog shows the
  //      regular shelf price for non-featured campaign variants (e.g. Yoghurt
  //      Skogsbär when only Jordgubb is the "featured" campaign product).
  // Deduplicate per (storeId, retailerProductId) to avoid double lookups.
  const iframeJobs: SearchJob[] = [];
  const addedIframeKeys = new Set<string>();
  for (const { store, products } of storeBulkData) {
    const bulkRids = new Set(
      products.map((p) => p.retailerProductId).filter((id): id is string => !!id)
    );
    // Build retailerProductId → Product map for catalog-vs-cart price check
    const bulkMap = new Map<string, Product>();
    for (const p of products) {
      if (p.retailerProductId) bulkMap.set(p.retailerProductId, p);
    }
    for (const item of productMatches) {
      if (!item.retailerProductId) continue;
      const notInBulk = !bulkRids.has(item.retailerProductId);
      const needsMemberPrice = item.hasMemberDiscount === true;

      // Trigger search when catalog effective price exceeds the cart price
      // by more than 1 cent — the catalog may be showing regular price while
      // the customer's actual price includes a named campaign discount.
      let catalogMissesDiscount = false;
      if (!notInBulk && item.currentPrice !== null) {
        const bp = bulkMap.get(item.retailerProductId);
        if (bp) {
          const ep = effectivePrice(bp);
          if (ep !== null && ep > item.currentPrice + 0.01) {
            catalogMissesDiscount = true;
          }
        }
      }

      if (notInBulk || needsMemberPrice || catalogMissesDiscount) {
        const key = `${store.accountId}:${item.retailerProductId}`;
        if (!addedIframeKeys.has(key)) {
          addedIframeKeys.add(key);
          iframeJobs.push({
            storeId: store.accountId,
            productName: item.name,
            retailerProductId: item.retailerProductId,
            quantity: item.quantity,
            // Dyraste varorna först om budgeten tar slut mitt i
            value: (item.currentPrice ?? 0) * item.quantity,
          });
        }
      }
    }
  }

  // Varusökningar mot v6-API:t. Varor i samma butik med samma sökfras delar ett
  // anrop (groupSearchJobs). Anropen skickas i små batchar: före varje batch
  // reserverar vi platser i budgeten, och efter första spärren stannar vi.
  // Varor som inte hunnit kontrolleras får lookup "not_checked" (visas som
  // "Ej kontrollerad" – inte som "saknas").
  const iframeByStore = new Map<
    string,
    Map<string, { price: number | null; available: boolean; maxDealUnits?: number; lookup: LookupStatus }>
  >();

  // Sparade sökresultat (högst 6 h gamla) används direkt – bara det som saknas söks.
  const jobsToRun: SearchJob[] = [];
  const jobQuantity = new Map<string, number>(); // `${butik}:${vara}` → antal i korgen
  {
    const jobsByStore = new Map<string, SearchJob[]>();
    for (const job of iframeJobs) {
      jobQuantity.set(`${job.storeId}:${job.retailerProductId}`, job.quantity);
      const list = jobsByStore.get(job.storeId) ?? [];
      list.push(job);
      jobsByStore.set(job.storeId, list);
    }
    for (const [sid, jobs] of jobsByStore) {
      const hits = await priceCache
        .getSearches(sid, jobs.map((j) => ({ retailerProductId: j.retailerProductId, quantity: j.quantity })))
        .catch(() => new Map());
      for (const job of jobs) {
        const hit = hits.get(searchKey(job.retailerProductId, job.quantity));
        if (!hit) {
          jobsToRun.push(job);
          continue;
        }
        if (!iframeByStore.has(sid)) iframeByStore.set(sid, new Map());
        iframeByStore.get(sid)!.set(job.retailerProductId, hit);
      }
    }
  }

  if (jobsToRun.length > 0 && icaTabId === null) {
    // Utan öppen ICA-flik kan sökningen inte köras – säg det i stället för att tiga.
    diagnostics.searchSkipped = true;
  }

  if (jobsToRun.length > 0 && icaTabId !== null) {
    const groups: SearchGroup[] = groupSearchJobs(jobsToRun);
    const runOptions: SearchRunOptions = {
      maxConcurrent: SEARCH_MAX_CONCURRENT,
      minGapMs: DEFAULT_BUDGET_CONFIG.minGapMs,
    };
    const progressDetail = `Söker kampanjpriser (${groups.length} anrop)…`;
    await persistComparisonProgress({
      status: "running",
      step: "iframe_fallback",
      current: 0,
      total: groups.length,
      detail: progressDetail,
    });

    let done = 0;
    while (done < groups.length) {
      let reserved: number;
      try {
        reserved = await budget.acquireMany(
          "search",
          Math.min(SEARCH_BATCH_GROUPS, groups.length - done)
        );
      } catch (e) {
        if (!(e instanceof BudgetPausedError)) throw e;
        diagnostics.pausedUntil = e.until; // spärr eller paus: resten blir "ej kontrollerade"
        break;
      }
      const batch = groups.slice(done, done + reserved);

      let results: SearchItemResult[] = [];
      try {
        const injected = await chrome.scripting.executeScript({
          target: { tabId: icaTabId },
          world: "MAIN",
          func: iframeLookupInMainWorld,
          args: [batch, runOptions],
        });
        results = (injected[0]?.result ?? []) as SearchItemResult[];
      } catch {
        /* sökningen misslyckades – fortsätt med enbart sortimentsdata */
      }

      // Lämna tillbaka platser som reserverades men inte användes (t.ex. efter spärr).
      const made = results.filter((r) => !r.sharedCall && r.at > 0).length;
      await budget.settle(reserved, made);

      let blockedInBatch = false;
      const toCache = new Map<
        string,
        Array<{ retailerProductId: string; quantity: number; result: CachedSearch }>
      >();
      for (const r of results) {
        if (r.at === 0) continue; // aldrig påbörjad (avbruten efter spärr)
        const retryAfterSec = parseRetryAfter(r.retryAfterRaw);
        const raw: RawCall = {
          kind: "search",
          status: r.status,
          at: r.at,
          matched: r.matched,
          ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
          ...(r.waf ? { waf: r.waf } : {}),
        };
        // Bara den som "äger" anropet loggas och rapporteras – delade varor är samma anrop.
        if (!r.sharedCall) {
          recorder.record(raw);
          await budget.report(r.status, retryAfterSec);
        }
        const lookup = lookupStatusFor(raw);
        if (lookup === "no_match") diagnostics.noMatchItems += 1;
        if (lookup === "blocked") blockedInBatch = true;
        const entry = {
          price: r.price,
          available: r.available,
          lookup,
          ...(r.maxDealUnits !== undefined ? { maxDealUnits: r.maxDealUnits } : {}),
        };
        if (!iframeByStore.has(r.storeId)) iframeByStore.set(r.storeId, new Map());
        iframeByStore.get(r.storeId)!.set(r.retailerProductId, entry);
        // Spara tryggt resultat (träff eller verkligt "saknas"); spärr/fel sparas inte.
        const qty = jobQuantity.get(`${r.storeId}:${r.retailerProductId}`);
        if (qty !== undefined) {
          const list = toCache.get(r.storeId) ?? [];
          list.push({ retailerProductId: r.retailerProductId, quantity: qty, result: entry });
          toCache.set(r.storeId, list);
        }
      }
      for (const [sid, entries] of toCache) {
        await priceCache.putSearches(sid, entries).catch(() => undefined);
      }

      done += batch.length;
      await persistComparisonProgress({
        status: "running",
        step: "iframe_fallback",
        current: done,
        total: groups.length,
        detail: progressDetail,
      });

      if (blockedInBatch) {
        diagnostics.pausedUntil = (await budget.snapshot()).blockedUntil;
        break;
      }
      if (results.length === 0) break; // injektionen gav inget – försök inte i evighet
    }
  }

  // Build final store prices (bulk + iframe merged via buildStorePrice)
  const storePrices = storeBulkData.map(({ store, products }) =>
    buildStorePrice(store, productMatches, products, iframeByStore.get(store.accountId))
  );

  return buildComparisonResult(productMatches, storePrices, storeId);
}

async function persistRebuildState(state: RebuildSessionState | null) {
  if (state === null) {
    await chrome.storage.session.remove("rebuildState");
    return;
  }
  await chrome.storage.session.set({ rebuildState: state });
}

async function saveComparisonCache(data: ComparisonSessionCache) {
  await chrome.storage.session.set({ comparisonCache: data });
}

async function persistComparisonProgress(state: ComparisonProgressState | null) {
  if (state === null) {
    await chrome.storage.session.remove("comparisonProgress");
    return;
  }
  await chrome.storage.session.set({ comparisonProgress: state });
}

// ─── Anropsbudget och anropslogg (persisterade) ──────────────────────────────

const CALL_LOG_KEY = "callLog";
const BUDGET_STATE_KEY = "budgetState";

/**
 * Sömn som håller service workern vaken: Chrome stoppar den efter ~30 s utan
 * aktivitet, men ett anrop till ett extension-API återställer tomgångstimern.
 * Behövs eftersom budgeten kan vänta flera minuter på en ledig plats.
 */
async function keepAliveSleep(ms: number): Promise<void> {
  const SLICE_MS = 20_000;
  let left = ms;
  while (left > 0) {
    const slice = Math.min(SLICE_MS, left);
    await new Promise<void>((resolve) => setTimeout(resolve, slice));
    left -= slice;
    if (left > 0) await chrome.storage.local.get(BUDGET_STATE_KEY);
  }
}

/**
 * Gemensam budget för ALLA anrop mot ICA (butikslista, korg, sortiment, sökningar,
 * korgkontroll). Tillståndet ligger i chrome.storage.local, så en paus efter spärr
 * gäller även om service workern startas om eller popupen stängs.
 */
const budget: CallBudget = createCallBudget({
  config: DEFAULT_BUDGET_CONFIG,
  sleep: keepAliveSleep,
  load: async () =>
    (await chrome.storage.local.get(BUDGET_STATE_KEY))[BUDGET_STATE_KEY] as
      | BudgetState
      | undefined,
  save: (state) => chrome.storage.local.set({ [BUDGET_STATE_KEY]: state }),
});

/** Sparade priser per butik (sortiment 12 h, sökresultat 6 h) i chrome.storage.local. */
const priceCache = createPriceCache({
  storage: chrome.storage.local as unknown as CacheStorage,
});

/**
 * Loggen ligger i chrome.storage.local (överlever omstart av tillägget/Chrome) och
 * skrivs löpande, så beviset finns kvar även om en körning avbryts av en spärr.
 * Skrivningarna köas så att två samtidiga operationer inte skriver över varandra.
 */
let logChain: Promise<unknown> = Promise.resolve();

function appendCallLog(added: CallRecord[]): Promise<CallRecord[]> {
  const run = logChain.then(async () => {
    const raw = await chrome.storage.local.get(CALL_LOG_KEY);
    const previous = (raw[CALL_LOG_KEY] as CallRecord[] | undefined) ?? [];
    const merged = mergeCallLog(previous, added, Date.now());
    await chrome.storage.local.set({ [CALL_LOG_KEY]: merged });
    return merged;
  });
  logChain = run.catch(() => undefined);
  return run;
}

async function readCallLog(): Promise<CallRecord[]> {
  await logChain.catch(() => undefined);
  return ((await chrome.storage.local.get(CALL_LOG_KEY))[CALL_LOG_KEY] as CallRecord[] | undefined) ?? [];
}

/** Recorder som sparar nya poster löpande (ca en gång per sekund). */
interface PersistingRecorder extends CallRecorder {
  /** Sparar allt som ännu inte sparats och väntar tills det är klart. */
  flush(): Promise<void>;
}

function createPersistingRecorder(): PersistingRecorder {
  const inner = createCallRecorder();
  let flushed = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let chain: Promise<void> = Promise.resolve();

  const flush = (): Promise<void> => {
    chain = chain.then(async () => {
      const all = inner.records();
      const fresh = all.slice(flushed);
      if (fresh.length === 0) return;
      flushed = all.length;
      await appendCallLog(fresh);
    });
    return chain;
  };
  const schedule = () => {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, 1000);
  };

  return {
    record: (call) => {
      inner.record(call);
      schedule();
    },
    recordAll: (calls) => {
      inner.recordAll(calls);
      schedule();
    },
    records: inner.records,
    flush,
  };
}

/**
 * Avslutar en operations loggning: sparar kvarvarande poster, bygger rapporten och
 * sparar den för popupen (nyckel "callReport" i session) samt skriver en rad i konsolen.
 */
async function finalizeCallReport(
  recorder: PersistingRecorder,
  diagnostics: ComparisonDiagnostics
): Promise<CallReport> {
  await recorder.flush();
  const records = recorder.records();
  const fullLog = await readCallLog();
  const now = Date.now();
  const report = buildCallReport(records, {
    failedCatalogueStores: diagnostics.failedCatalogueStores,
    storesCompared: diagnostics.storesCompared,
    storesAvailable: diagnostics.storesAvailable,
    searchSkipped: diagnostics.searchSkipped,
    pausedUntil: diagnostics.pausedUntil,
    noMatchItems: diagnostics.noMatchItems,
    cache: priceCache.usage(),
    callsLast5Min: countInWindow(fullLog, now),
    windowLog: fullLog,
    now,
  });
  await chrome.storage.session.set({ callReport: report });
  console.info("[ICA-anrop]", report, {
    lihpAddedUniqueProducts: diagnostics.lihpAdded,
  });
  return report;
}

// ─── Message handler ─────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message.type === "REBUILD_STARTED") {
      const { total, storeName } = message as {
        total: number;
        storeName: string;
      };
      await persistRebuildState({
        status: "running",
        total,
        storeName,
        current: 0,
        itemName: "",
      });
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "REBUILD_PROGRESS") {
      const { current, total, itemName, status } = message as {
        current: number;
        total: number;
        itemName: string;
        status: "added" | "not_found";
      };
      const raw = await chrome.storage.session.get("rebuildState");
      const prev = raw.rebuildState as RebuildSessionState | undefined;
      const storeName =
        prev?.status === "running"
          ? prev.storeName
          : prev?.status === "complete"
          ? prev.storeName
          : "Butik";
      await persistRebuildState({
        status: "running",
        total,
        storeName,
        current,
        itemName,
        itemStatus: status,
      });
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "REBUILD_COMPLETE") {
      const { added, failed, failedItems } = message as {
        added: number;
        failed: number;
        failedItems: string[];
      };
      const prev = (await chrome.storage.session.get("rebuildState"))
        .rebuildState as RebuildSessionState | undefined;
      const total =
        prev?.status === "running"
          ? prev.total
          : prev?.status === "complete"
          ? prev.total
          : added + failed;
      const storeName =
        prev?.status === "running"
          ? prev.storeName
          : prev?.status === "complete"
          ? prev.storeName
          : "Butik";
      await persistRebuildState({
        status: "complete",
        total,
        storeName,
        added,
        failed,
        failedItems,
      });
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "CHECK_CART_FINGERPRINT") {
      const raw = await chrome.storage.session.get("comparisonCache");
      const cache = raw.comparisonCache as ComparisonSessionCache | undefined;
      if (!cache) {
        sendResponse({ stale: false, hasCache: false });
        return;
      }
      const state = await getStoredState();
      const storeId: string | null =
        state.storeId ?? (await queryStoreIdFromTab());
      if (!storeId) {
        sendResponse({ stale: false, hasCache: true, uncertain: true });
        return;
      }
      // Korgkontrollen körs varje gång popupen visar ett resultat och räknas mot
      // anropsgränsen – logga den, och tolka ett fel som "osäkert" i stället för
      // att lämna popupen utan svar.
      const recorder = createPersistingRecorder();
      try {
        // enrich: false → bara korgen (1 anrop). Fingeravtrycket använder bara
        // productId + antal, så de 2 sortimentsanropen för namn behövs inte.
        const cartItems = await fetchActiveCart(storeId, { recorder, budget }, { enrich: false });
        const fp = fingerprintFromCartItems(cartItems);
        sendResponse({
          stale: fp !== cache.cartFingerprint,
          hasCache: true,
          uncertain: false,
        });
      } catch {
        sendResponse({ stale: false, hasCache: true, uncertain: true });
      } finally {
        await recorder.flush();
      }
      return;
    }

    if (message.type === "ICA_INITIAL_STATE") {
      await saveState({
        storeId: message.storeId,
        regionId: message.regionId ?? null,
      });
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "GET_STATE") {
      const state = await getStoredState();
      // If no storeId in storage, try to get it from the open tab right now
      const storeId = state.storeId ?? (await queryStoreIdFromTab());
      sendResponse({
        type: "STATE_UPDATE",
        storeId,
        zipCode: state.zipCode,
      });
      return;
    }

    if (message.type === "SAVE_ZIP") {
      await saveState({ zipCode: message.zipCode });
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "OPEN_CHEAPEST_CART") {
      const { items, targetStoreId, targetStoreName } = message as {
        items: Array<{ productId: string; quantity: number; name: string }>;
        targetStoreId: string;
        targetStoreName?: string;
      };
      const storeName =
        typeof targetStoreName === "string" && targetStoreName.length > 0
          ? targetStoreName
          : "Butik";

      const existingTabId = await findIcaTabId();
      if (existingTabId !== null) {
        // Focus the ICA tab so the user sees the cart being rebuilt
        chrome.tabs.update(existingTabId, { active: true }).catch(() => {});
        chrome.tabs.get(existingTabId).then((tab) => {
          if (tab.windowId) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
        }).catch(() => {});

        // Reuse the open ICA tab — fastest path, no navigation needed before inject
        chrome.scripting.executeScript({
          target: { tabId: existingTabId },
          world: "MAIN",
          func: applyCartInMainWorld,
          args: [items, targetStoreId, storeName],
        }).catch((e) => console.error("applyCartInMainWorld failed", e));
      } else {
        // No ICA tab open — create one at the target store and inject after load
        const tab = await chrome.tabs.create({
          url: `https://handlaprivatkund.ica.se/stores/${targetStoreId}`,
        });
        const listener = (changedTabId: number, info: { status?: string }) => {
          if (changedTabId !== tab.id || info.status !== "complete") return;
          chrome.tabs.onUpdated.removeListener(listener);
          chrome.scripting.executeScript({
            target: { tabId: tab.id! },
            world: "MAIN",
            func: applyCartInMainWorld,
            args: [items, targetStoreId, storeName],
          }).catch((e) => console.error("applyCartInMainWorld failed", e));
        };
        chrome.tabs.onUpdated.addListener(listener);
      }

      sendResponse({ ok: true });
      return;
    }

    if (message.type === "GET_COMPARISON") {
      const state = await getStoredState();
      const zipCode: string = message.zipCode ?? state.zipCode;
      // Prefer the storeId sent by the popup (queried from the active ICA tab),
      // which correctly reflects which tab the user clicked the extension from.
      // Fall back to stored state, then actively query any open ICA tab.
      const storeId: string | null =
        message.storeId ?? state.storeId ?? (await queryStoreIdFromTab());

      if (!storeId) {
        sendResponse({
          type: "COMPARISON_ERROR",
          error: "NO_STORE — besök handlaprivatkund.ica.se och logga in",
        });
        return;
      }
      if (!zipCode) {
        sendResponse({
          type: "COMPARISON_ERROR",
          error: "NO_ZIP — ange ditt postnummer",
        });
        return;
      }

      // Ett recorder-objekt per körning: alla anrop loggas, även när körningen
      // misslyckas (då är rapporten extra viktig – t.ex. vid spärr).
      const recorder = createPersistingRecorder();
      const diagnostics = newDiagnostics();
      try {
        const result = await runComparison(storeId, zipCode, recorder, diagnostics);
        await saveComparisonCache({
          timestamp: Date.now(),
          sourceStoreId: storeId,
          cartFingerprint: fingerprintFromProductMatches(result.cartItems),
          results: result,
        });
        sendResponse({ type: "COMPARISON_RESULT", data: result });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "UNKNOWN_ERROR";
        sendResponse({ type: "COMPARISON_ERROR", error: msg });
      } finally {
        await finalizeCallReport(recorder, diagnostics).catch((e) =>
          console.error("finalizeCallReport failed", e)
        );
        await persistComparisonProgress(null);
      }
      return;
    }
  })();

  // Return true to keep the message channel open for async responses
  return true;
});
