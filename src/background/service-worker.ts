import {
  fetchStoresForZip,
  fetchActiveCart,
  type ApiContext,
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
  type RawCall,
} from "../api/callLog";
import {
  BudgetPausedError,
  DEFAULT_BUDGET_CONFIG,
  createCallBudget,
  type BudgetState,
  type CallBudget,
} from "../api/callBudget";
import { createPriceCache, type CacheStorage, type CachedDecorated } from "../api/priceCache";
import { MAX_STORES_PER_RUN, selectStores } from "../utils/runPlanning";
import { decorateInMainWorld } from "./mainWorld";
import { HISTORY_MAX, mergeHistory, pickPadding, type HistoryEntry } from "../utils/itemHistory";
import {
  DECORATE_MAX_IDS,
  planDecorateGroups,
  priceFromDecorated,
  missingDecorated,
  unverifiedDecorated,
  toStoreProduct,
  type DecorateItem,
  type DecorateRunOptions,
  type DecorateRunResult,
  type DecoratedPrice,
} from "../utils/decorate";
import {
  buildProductMatches,
  buildStorePrice,
  buildComparisonResult,
} from "../utils/priceComparison";
import type {
  StoredState,
  ComparisonResult,
  RebuildSessionState,
  ComparisonSessionCache,
  ComparisonProgressState,
  Product,
  StorePrice,
  PendingStore,
  PartialComparison,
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

/** Hur många decorate-anrop som reserveras från budgeten åt gången. */
const DECORATE_BATCH_CALLS = 6;
/** Så många id eller fler i ett anrop som ger tomt svar räknas som misstänkt (se runComparison). */
const DECORATE_EMPTY_SUSPECT_MIN_IDS = 4;
/** Högsta antal fyllnadsvaror ur historiken som läggs till i ett anrop. */
const DECORATE_PADDING_CAP = 12;
/** Samtidiga anrop i sidan (lågt – jämnt tempo i stället för bursts). */
const DECORATE_MAX_CONCURRENT = 2;

/** Sidoeffekter på rapporten som runComparison fyller på (läses i handlern). */
interface ComparisonDiagnostics {
  /** Butiker som inte gav något tolkbart prissvar (de utesluts ur jämförelsen) */
  failedCatalogueStores: number;
  /** Butiker som jämfördes, av hur många som fanns */
  storesCompared: number;
  storesAvailable: number;
  /** Ingen ICA-flik var öppen, så det som saknades i cachen kunde inte hämtas */
  searchSkipped: boolean;
  /** Tidpunkt då budgeten pausade körningen (spärr), annars null */
  pausedUntil: number | null;
  /** Antal VAROR där sökningen svarade 200 utan träff (saknas på riktigt) */
  noMatchItems: number;
  /** Varor där korgens pris i hemmabutiken är lägre än prisuppslaget visar (t.ex. Stammis) */
  priceGapItems: number;
  /** ICA avvisade anropen med CSRF-fel (sidans token förlegad) – ingen spärr */
  csrfFailed: boolean;
}

function newDiagnostics(): ComparisonDiagnostics {
  return {
    failedCatalogueStores: 0,
    searchSkipped: false,
    storesCompared: 0,
    storesAvailable: 0,
    pausedUntil: null,
    noMatchItems: 0,
    priceGapItems: 0,
    csrfFailed: false,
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

  // Bara productId + antal + korgpris behövs här. Namn och retailerProductId kommer
  // från prisuppslaget (decorate) längre ner, så sortimentsanropen (2 st) sparas.
  const cartItems = await fetchActiveCart(storeId, ctx, { enrich: false });
  if (!cartItems.length) {
    throw new Error("EMPTY_CART");
  }

  // Injiceringen kräver en öppen ICA-flik: sidans CSRF-token och sessionen behövs.
  const icaTabId = await findIcaTabId();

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
  // Butikerna som var billigast förra gången hämtas först, så delresultatet blir användbart tidigt.
  const selection = selectStores(allStores, storeId, MAX_STORES_PER_RUN, await loadStoreRanking());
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
    detail: "Hämtar priser från varje butik…",
  });

  // ── Prisuppslag (decorate): ETT anrop per butik ger hyllpris, aktuellt pris och
  // kampanjer för hela korgen. productId är densamma i alla butiker, så samma lista
  // skickas till varje butik. Sparade uppslag (högst 6 h gamla) används direkt, och
  // eftersom cachen håller RÅDATA räknas priset om lokalt när antalet i korgen ändrats.
  const wanted: DecorateItem[] = [];
  const quantityOf = new Map<string, number>();
  for (const m of productMatches) {
    if (quantityOf.has(m.productId)) continue;
    quantityOf.set(m.productId, m.quantity);
    wanted.push({ productId: m.productId, quantity: m.quantity });
  }

  // Historik över varor i korgen: används för att fylla upp anrop (se itemHistory.ts).
  const history = mergeHistory(await loadItemHistory(), [...quantityOf.keys()], Date.now());
  await saveItemHistory(history);

  /** butik → productId → tolkat pris */
  const priceByStore = new Map<string, Map<string, DecoratedPrice>>();
  const setPrice = (sid: string, pid: string, d: DecoratedPrice): void => {
    let m = priceByStore.get(sid);
    if (!m) priceByStore.set(sid, (m = new Map()));
    m.set(pid, d);
  };

  const wantedIds = wanted.map((w) => w.productId);
  const missingByStore: Array<{ storeId: string; items: DecorateItem[] }> = [];
  for (const store of stores) {
    const hits = await priceCache.getDecorated(store.accountId, wantedIds).catch(() => new Map());
    const missing: DecorateItem[] = [];
    for (const item of wanted) {
      const hit = hits.get(item.productId);
      if (!hit) {
        missing.push(item);
      } else if (hit.found && hit.raw) {
        setPrice(store.accountId, item.productId, priceFromDecorated(hit.raw, item.quantity));
      } else {
        setPrice(store.accountId, item.productId, missingDecorated());
      }
    }
    if (missing.length === 0) continue;

    // Fyll upp sista anropet med varor ur historiken som butikens cache saknar: ett anrop
    // kostar lika mycket för 3 som för 24 id, så de hämtas i förväg utan extra anrop.
    const room = Math.min(DECORATE_PADDING_CAP, (DECORATE_MAX_IDS - (missing.length % DECORATE_MAX_IDS)) % DECORATE_MAX_IDS);
    if (room > 0) {
      const have = await priceCache
        .getDecorated(store.accountId, history.map((h) => h.id), { track: false })
        .catch(() => new Map());
      const exclude = new Set<string>([...quantityOf.keys(), ...have.keys()]);
      for (const id of pickPadding(history, exclude, room)) {
        missing.push({ productId: id, quantity: 1, extra: true });
      }
    }
    missingByStore.push({ storeId: store.accountId, items: missing });
  }
  const groups = planDecorateGroups(missingByStore);

  // Utan öppen ICA-flik går det inte att hämta något nytt (token och session finns i sidan).
  // Det som finns i cachen visas ändå; bara om inget alls finns blir det ett fel (se längst ner).
  if (groups.length > 0 && icaTabId === null) diagnostics.searchSkipped = true;

  /** Fyller i namn och retailerProductId ur prisuppslagen (hemmabutiken först i listan). */
  const fillIdentity = (): void => {
    for (const m of productMatches) {
      for (const map of priceByStore.values()) {
        const d = map.get(m.productId);
        if (!d) continue;
        if (!m.retailerProductId && d.retailerProductId) m.retailerProductId = d.retailerProductId;
        if (m.name === "Okänd vara" && d.name) m.name = d.name;
        if (m.retailerProductId && m.name !== "Okänd vara") break;
      }
    }
  };

  /**
   * Bygger resultatet av det som hunnit hämtas. En butik utan ETT enda tolkbart svar (spärr,
   * fel, aldrig körd) utelämnas i stället för att visas som "allt saknas" och listas som
   * "ej jämförd" med orsak. Returnerar null om ingen butik har något svar.
   */
  const assemble = (): { result: ComparisonResult; noAnswerStores: number } | null => {
    fillIdentity();
    const storePrices: StorePrice[] = [];
    const pendingStores: PendingStore[] = [];
    let noAnswerStores = 0;
    for (const store of stores) {
      const map = priceByStore.get(store.accountId);
      const info = { storeId: store.accountId, storeName: store.name, storeFormat: store.storeFormat };
      if (!map) {
        pendingStores.push({ ...info, reason: "not_reached" });
        continue;
      }
      const answers = [...map.values()];
      if (!answers.some((d) => d.lookup === "found" || d.lookup === "no_match")) {
        noAnswerStores += 1;
        pendingStores.push({ ...info, reason: answers.some((d) => d.lookup === "blocked") ? "blocked" : "error" });
        continue;
      }
      const products: Product[] = [];
      const lookups = new Map<
        string,
        { price: number | null; available: boolean; maxDealUnits?: number; lookup: DecoratedPrice["lookup"] }
      >();
      for (const m of productMatches) {
        const d = map.get(m.productId);
        if (!d) continue; // varan hann inte kontrolleras i den här butiken
        const product = toStoreProduct(m.productId, m.retailerProductId, d);
        if (product) products.push(product);
        const rid = m.retailerProductId ?? d.retailerProductId;
        if (rid) {
          lookups.set(rid, {
            price: d.price,
            available: d.available,
            lookup: d.lookup,
            ...(d.maxDealUnits !== undefined ? { maxDealUnits: d.maxDealUnits } : {}),
          });
        }
      }
      storePrices.push(buildStorePrice(store, productMatches, products, lookups));
    }
    if (!storePrices.length) return null;
    const result: ComparisonResult = {
      ...buildComparisonResult(productMatches, storePrices, storeId),
      pendingStores,
      storesTotal: stores.length,
    };
    return { result, noAnswerStores };
  };

  /** Publicerar ett delresultat så att popupen kan visa det medan resten hämtas. */
  const publishPartial = async (): Promise<void> => {
    const built = assemble();
    if (!built) return;
    const partial: PartialComparison = { at: Date.now(), result: built.result };
    await chrome.storage.session.set({ comparisonPartial: partial }).catch(() => undefined);
  };

  // Det som redan fanns i cachen visas direkt, innan det första anropet skickas.
  if (groups.length > 0) await publishPartial();

  const runOptions: DecorateRunOptions = {
    maxConcurrent: DECORATE_MAX_CONCURRENT,
    minGapMs: DEFAULT_BUDGET_CONFIG.minGapMs,
  };
  let done = 0;
  while (done < groups.length && icaTabId !== null) {
    let reserved: number;
    try {
      reserved = await budget.acquireMany("decorate", Math.min(DECORATE_BATCH_CALLS, groups.length - done));
    } catch (e) {
      if (!(e instanceof BudgetPausedError)) throw e;
      diagnostics.pausedUntil = e.until; // spärr eller paus: resten blir "ej jämförda"
      break;
    }
    const batch = groups.slice(done, done + reserved);

    let run: DecorateRunResult = { calls: [], tokenMissing: false };
    try {
      const injected = await chrome.scripting.executeScript({
        target: { tabId: icaTabId },
        world: "MAIN",
        func: decorateInMainWorld,
        args: [batch, runOptions],
      });
      run = (injected[0]?.result ?? run) as DecorateRunResult;
    } catch {
      /* injiceringen misslyckades – inget att tolka i den här batchen */
    }

    // Lämna tillbaka platser som reserverades men inte användes (t.ex. efter spärr).
    await budget.settle(reserved, run.calls.length);

    if (run.tokenMissing) {
      // Fliken har ingen CSRF-token (inte en inloggad ICA-sida): inga anrop gjordes.
      diagnostics.csrfFailed = true;
      break;
    }

    let stop = false;
    const toCache = new Map<string, Array<{ productId: string; item: CachedDecorated }>>();
    for (const call of run.calls) {
      const group = batch[call.groupIndex];
      if (!group) continue;

      if (call.csrfFailure) {
        // Förlegad token är inte en spärr: logga som fel och rapportera inte 403 till
        // budgeten, annars skulle kretsbrytaren pausa i onödan.
        diagnostics.csrfFailed = true;
        recorder.record({ kind: "decorate", status: 0, at: call.at });
        await budget.report(0);
        stop = true;
        continue;
      }

      const retryAfterSec = parseRetryAfter(call.retryAfterRaw);
      const raw: RawCall = {
        kind: "decorate",
        status: call.status,
        at: call.at,
        ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
        ...(call.waf ? { waf: call.waf } : {}),
      };
      recorder.record(raw);
      await budget.report(call.status, retryAfterSec);
      // Anropsnivå: ok → "found", 429/403/405/202 → "blocked", annars "error".
      let outcome = lookupStatusFor({ ...raw, matched: true });
      // Ett 200-svar utan en enda produkt för ett anrop med många id är misstänkt (ändrat
      // svarsformat eller halvt svar), inte "butiken säljer ingenting av detta". Behandla det
      // som fel så att det inte sparas i cachen och inte får hela butiken att se tom ut.
      if (outcome === "found" && call.products.length === 0 && group.items.length >= DECORATE_EMPTY_SUSPECT_MIN_IDS) {
        outcome = "error";
      }
      if (outcome === "blocked") stop = true; // captcha/spärr: inga fler anrop alls

      for (const item of group.items) {
        const rawProduct =
          outcome === "found" ? call.products.find((p) => p.productId === item.productId) : undefined;
        if (outcome === "found") {
          // Trygga svar (träff eller verkligt "saknas") sparas som rådata, även för fyllnadsvaror.
          const list = toCache.get(call.storeId) ?? [];
          list.push({
            productId: item.productId,
            item: rawProduct ? { found: true, raw: rawProduct } : { found: false },
          });
          toCache.set(call.storeId, list);
        }
        if (item.extra) continue; // fyllnadsvaror ingår aldrig i jämförelsen
        let d: DecoratedPrice;
        if (outcome === "found") {
          d = rawProduct ? priceFromDecorated(rawProduct, item.quantity) : missingDecorated();
          if (d.lookup === "no_match") diagnostics.noMatchItems += 1;
        } else {
          d = unverifiedDecorated(outcome === "blocked" ? "blocked" : "error");
        }
        setPrice(call.storeId, item.productId, d);
      }
    }
    for (const [sid, entries] of toCache) {
      await priceCache.putDecorated(sid, entries).catch(() => undefined);
    }

    done += batch.length;
    await persistComparisonProgress({
      status: "running",
      step: "store_catalogues",
      current: Math.min(n, Math.round((done / groups.length) * n)),
      total: n,
      detail: "Hämtar priser…",
    });
    await publishPartial(); // delresultat efter varje batch, även den som blev spärrad

    if (stop) {
      if (!diagnostics.csrfFailed) diagnostics.pausedUntil = (await budget.snapshot()).blockedUntil;
      break;
    }
    if (run.calls.length === 0) break; // injektionen gav inget – försök inte i evighet
  }

  // Varor där korgens pris är lägre än uppslaget visar (t.ex. Stammis-pris som uppslaget
  // saknar): jämförelsen kan överskatta dem, så det ska synas i rapporten.
  const homePrices = priceByStore.get(storeId);
  if (homePrices) {
    for (const m of productMatches) {
      const d = homePrices.get(m.productId);
      if (d?.available && d.price !== null && m.currentPrice !== null && d.price > m.currentPrice + 0.01) {
        diagnostics.priceGapItems += 1;
      }
    }
  }

  const built = assemble();
  diagnostics.failedCatalogueStores = built?.noAnswerStores ?? 0;
  diagnostics.storesCompared = built ? built.result.stores.length : 0;

  if (!built) {
    // Säg som det är när orsaken är en spärr, token eller saknad flik, i stället för ett datafel.
    if (diagnostics.csrfFailed) throw new Error("ICA_TOKEN_STALE");
    const blocked = recorder.records().find((r) => r.outcome === "blocked");
    if (blocked) throw new Error(`BLOCKED_HTTP_${blocked.status}`);
    if (diagnostics.pausedUntil !== null) {
      throw new BudgetPausedError(diagnostics.pausedUntil, "blocked");
    }
    if (diagnostics.searchSkipped) throw new Error("NO_ICA_TAB");
    throw new Error("NO_STORE_DATA");
  }
  return built.result;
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

// ─── Historik och butiksranking (lokalt, ingen extra nätverkstrafik) ─────────

const ITEM_HISTORY_KEY = "itemHistory";
const STORE_RANKING_KEY = "storeRanking";

/** Varor som setts i korgen (för att fylla upp decorate-anrop). Fel läses som tom historik. */
async function loadItemHistory(): Promise<HistoryEntry[]> {
  try {
    const raw = (await chrome.storage.local.get(ITEM_HISTORY_KEY))[ITEM_HISTORY_KEY];
    return Array.isArray(raw) ? (raw as HistoryEntry[]) : [];
  } catch {
    return [];
  }
}

async function saveItemHistory(history: HistoryEntry[]): Promise<void> {
  try {
    await chrome.storage.local.set({ [ITEM_HISTORY_KEY]: history.slice(0, HISTORY_MAX) });
  } catch {
    /* best-effort: historiken är bara en förbättring */
  }
}

/** Butik-id i den ordning de var billigast förra gången (billigast först). */
async function loadStoreRanking(): Promise<string[]> {
  try {
    const raw = (await chrome.storage.local.get(STORE_RANKING_KEY))[STORE_RANKING_KEY];
    return Array.isArray(raw) ? (raw as unknown[]).filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Sparar ordningen från ett resultat: jämförda butiker efter pris, sedan tidigare rankade
 * butiker som inte ingick den här gången (så en avbruten körning inte glömmer resten).
 */
async function saveStoreRanking(result: ComparisonResult): Promise<void> {
  try {
    const compared = result.stores.map((s) => s.storeId);
    const previous = await loadStoreRanking();
    const ranking = [...compared, ...previous.filter((id) => !compared.includes(id))].slice(0, 500);
    await chrome.storage.local.set({ [STORE_RANKING_KEY]: ranking });
  } catch {
    /* best-effort */
  }
}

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
    priceGapItems: diagnostics.priceGapItems,
    csrfFailed: diagnostics.csrfFailed,
    cache: priceCache.usage(),
    callsLast5Min: countInWindow(fullLog, now),
    windowLog: fullLog,
    now,
  });
  await chrome.storage.session.set({ callReport: report });
  console.info("[ICA-anrop]", report);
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
        // Korgen hämtades ändå: notera varorna så att nästa körning kan fylla upp anrop med dem.
        void loadItemHistory().then((h) =>
          saveItemHistory(mergeHistory(h, cartItems.map((i) => i.productId), Date.now()))
        );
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
        await saveStoreRanking(result);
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
        // Delresultatet städas först: popupen ser att körningen är slut när förloppet försvinner.
        await chrome.storage.session.remove("comparisonPartial").catch(() => undefined);
        await persistComparisonProgress(null);
      }
      return;
    }
  })();

  // Return true to keep the message channel open for async responses
  return true;
});
