/**
 * Integrationstest: kör HELA service workern (GET_COMPARISON, CHECK_CART_FINGERPRINT)
 * mot en låtsas-chrome och en mockad fetch. Inga riktiga anrop till ICA.
 * Verifierar antal anrop, butiksbegränsning, spärrhantering och paus.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Snabb budgetkonfiguration (inga riktiga väntetider), men samma regler.
vi.mock("../api/callBudget", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../api/callBudget")>();
  return {
    ...orig,
    DEFAULT_BUDGET_CONFIG: { ...orig.DEFAULT_BUDGET_CONFIG, minGapMs: 0, limit: 200, cooldownBaseMs: 300_000 },
  };
});

type Listener = (msg: unknown, sender: unknown, send: (r: unknown) => void) => unknown;

function makeChrome() {
  const local: Record<string, unknown> = {};
  const session: Record<string, unknown> = {};
  let listener: Listener | null = null;

  const area = (store: Record<string, unknown>) => ({
    get: (keys?: unknown, cb?: (r: Record<string, unknown>) => void) => {
      const pick = (): Record<string, unknown> => {
        if (keys === undefined || keys === null) return { ...store };
        const list = typeof keys === "string" ? [keys] : (keys as string[]);
        return Object.fromEntries(list.filter((k) => k in store).map((k) => [k, store[k]]));
      };
      const out = pick();
      cb?.(out);
      return Promise.resolve(out);
    },
    set: (o: Record<string, unknown>, cb?: () => void) => {
      Object.assign(store, JSON.parse(JSON.stringify(o)));
      cb?.();
      return Promise.resolve();
    },
    remove: (k: string) => {
      delete store[k];
      return Promise.resolve();
    },
  });

  const chromeStub = {
    storage: { local: area(local), session: area(session), onChanged: { addListener() {} } },
    runtime: {
      onMessage: { addListener: (l: Listener) => (listener = l) },
    },
    tabs: {
      query: async () => [{ id: 7, windowId: 1 }],
      sendMessage: async () => ({}),
    },
    // Kör den injicerade funktionen i processen (den använder global fetch och window)
    scripting: {
      executeScript: async (o: { func: (...a: unknown[]) => unknown; args: unknown[] }) => [
        { result: await o.func(...o.args) },
      ],
    },
  };
  return {
    chromeStub,
    local,
    session,
    send: (message: unknown) =>
      new Promise<any>((resolve) => {
        listener!(message, {}, resolve);
      }),
  };
}

const res = (status: number, body: unknown = {}, headers: Record<string, string> = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
  json: async () => body,
});

/** Hemmabutik + antal övriga butiker. */
const makeStores = (n: number) => ({
  forHomeDelivery: [
    { accountId: "home", name: "Maxi Hem", city: "X", storeFormat: "maxi", deliveryMethods: ["HOME_DELIVERY"] },
    ...Array.from({ length: n - 1 }, (_, i) => ({
      accountId: `st${i}`,
      name: `Butik ${String(i).padStart(2, "0")}`,
      city: "X",
      storeFormat: i % 2 ? "kvantum" : "nara",
      deliveryMethods: ["HOME_DELIVERY"],
    })),
  ],
});

/** Korg med fyra varor; de två första har antal 2 (→ sökning krävs). */
const CART = {
  items: [
    { productId: "p-1", quantity: 2, price: { amount: "20.00" }, finalPrice: { amount: "20.00" } },
    { productId: "p-2", quantity: 2, price: { amount: "30.00" }, finalPrice: { amount: "30.00" } },
    { productId: "p-3", quantity: 1, price: { amount: "10.00" }, finalPrice: { amount: "10.00" } },
    { productId: "p-4", quantity: 1, price: { amount: "15.00" }, finalPrice: { amount: "15.00" } },
  ],
};
const NAMES: Record<string, string> = { "1": "Mjölk Arla", "2": "Smör Bregott", "3": "Kaffe Gevalia", "4": "Bröd Pågen" };
/** Katalogpriser lika med korgpriserna, så att bara varor med antal > 1 kräver sökning. */
const CART_PRICE: Record<string, string> = { "1": "20.00", "2": "30.00", "3": "10.00", "4": "15.00" };
/** Sortiment med de givna varorna (standard: alla fyra). */
const catalogue = (ids: number[] = [1, 2, 3, 4]) => ({
  productGroups: [
    {
      products: ids.map((i) => ({
        product: { productId: `p-${i}`, retailerProductId: `R${i}`, name: NAMES[i], price: { amount: CART_PRICE[i] } },
      })),
    },
  ],
});
const SEARCH = {
  productGroups: [
    {
      decoratedProducts: [1, 2, 3, 4].map((i) => ({
        retailerProductId: `R${i}`,
        available: true,
        price: { amount: String(10 + i) },
      })),
    },
  ],
};

let env: ReturnType<typeof makeChrome>;
let fetchMock: ReturnType<typeof vi.fn>;
/** Räkna anrop per typ via URL. */
const callsTo = (part: string) => fetchMock.mock.calls.filter((c) => String(c[0]).includes(part)).length;

/** Standardrouter: allt lyckas. `override` får först välja svar. */
function route(stores: number, override?: (url: string) => ReturnType<typeof res> | undefined) {
  fetchMock.mockImplementation(async (input: unknown) => {
    const url = String(input);
    const o = override?.(url);
    if (o) return o;
    if (url.includes("/store/v1")) return res(200, makeStores(stores));
    if (url.includes("/carts/active")) return res(200, CART);
    if (url.includes("v5/product-pages")) return res(200, catalogue());
    if (url.includes("v6/product-pages/search")) return res(200, SEARCH);
    return res(404);
  });
}

beforeEach(async () => {
  vi.resetModules();
  env = makeChrome();
  fetchMock = vi.fn();
  vi.stubGlobal("chrome", env.chromeStub);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("window", { __INITIAL_STATE__: {} });
  env.local.storeId = "home"; // sätts i verkligheten av content-scriptet
  await import("./service-worker");
});
afterEach(async () => {
  // Handlern svarar innan dess finally-block (rapport, rensning av förlopp) är klart.
  // Vänta in det innan chrome-stubben tas bort, annars kastar den sista skrivningen.
  await vi.waitFor(() => expect(env.session.comparisonProgress).toBeUndefined());
  vi.unstubAllGlobals();
});

const compare = (storeId = "home") => env.send({ type: "GET_COMPARISON", zipCode: "12345", storeId });
const report = async () => {
  await vi.waitFor(() => expect(env.session.callReport).toBeDefined());
  return env.session.callReport as any;
};

describe("jämförelse med många butiker", () => {
  it("jämför alla butiker – och en omkörning kräver bara butikslista och korg", async () => {
    route(40);
    const first = await compare();
    expect(first.type).toBe("COMPARISON_RESULT");
    expect(first.data.stores).toHaveLength(40);

    const r1 = await report();
    expect(r1).toMatchObject({ storesCompared: 40, storesAvailable: 40, blocked: 0 });
    // butikslista 1 + korg 1 + sortiment 40×2 (hemmabutiken återanvänds) + sökningar 40×2
    expect(callsTo("/store/v1")).toBe(1);
    expect(callsTo("/carts/active")).toBe(1);
    expect(callsTo("v5/product-pages")).toBe(80);
    expect(callsTo("v6/product-pages/search")).toBe(80);
    expect(r1.total).toBe(162);
    expect(r1.cache?.catalogueHits ?? 0).toBe(0);

    // Samma korg igen: sortiment och sökresultat kommer från cachen.
    fetchMock.mockClear();
    delete env.session.callReport; // report() väntar annars inte på den nya rapporten
    const second = await compare();
    expect(second.type).toBe("COMPARISON_RESULT");
    expect(second.data.stores).toHaveLength(40);
    expect(callsTo("v5/product-pages")).toBe(0);
    expect(callsTo("v6/product-pages/search")).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2); // butikslista + korg
    const r2 = await report();
    expect(r2.cache).toMatchObject({ catalogueHits: 40, searchHits: 80 });
    // Priserna är desamma som i den första körningen.
    expect(second.data.stores.map((x: any) => x.totalPrice)).toEqual(
      first.data.stores.map((x: any) => x.totalPrice)
    );
  });

  it("sparar inte sortiment eller sökresultat som spärrades", async () => {
    // Alla v6-sökningar spärras (429); sortimenten går bra.
    route(4, (u) => (u.includes("v6/product-pages/search") ? res(429, {}, { "retry-after": "120" }) : undefined));
    await compare();
    const keys = Object.keys(env.local);
    expect(keys.some((k) => k.startsWith("catCache:"))).toBe(true);
    // Inget spärrat sökresultat får hamna i cachen.
    const srch = keys.filter((k) => k.startsWith("srchCache:"));
    for (const k of srch) {
      expect(Object.values(env.local[k] as Record<string, any>).every((e) => e.lookup === "found" || e.lookup === "no_match")).toBe(true);
    }
  });

  it("hämtar källbutikens sortiment bara en gång (inte en gång för namn och en gång som butik)", async () => {
    route(3);
    await compare();
    expect(callsTo("/stores/home/api/webproductpagews/v5")).toBe(2);
  });

  it("loggar alla anrop löpande i storage.local", async () => {
    route(4);
    await compare();
    await report();
    const log = env.local.callLog as any[];
    expect(log.length).toBe(fetchMock.mock.calls.length);
    expect(log.every((r) => r.outcome === "ok")).toBe(true);
  });
});

describe("korgkontroll i popupen", () => {
  it("gör ETT anrop (förut tre)", async () => {
    route(3);
    await compare();
    await report();
    fetchMock.mockClear();
    const resp = await env.send({ type: "CHECK_CART_FINGERPRINT" });
    expect(resp).toMatchObject({ hasCache: true, uncertain: false, stale: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("svarar 'osäker' i stället för att tiga när korgen är spärrad", async () => {
    route(3);
    await compare();
    await report();
    route(3, (u) => (u.includes("/carts/active") ? res(429) : undefined));
    const resp = await env.send({ type: "CHECK_CART_FINGERPRINT" });
    expect(resp).toMatchObject({ hasCache: true, uncertain: true });
  });
});

describe("spärr under körningen", () => {
  it("slutar söka efter första 429, markerar varor som spärrade (inte saknade) och pausar", async () => {
    // Övriga butiker saknar vara 3 och 4 i sortimentet → de måste sökas, och sökningen spärras.
    route(4, (u) => {
      if (u.includes("v6/product-pages/search")) return res(429, {}, { "retry-after": "120" });
      if (u.includes("/stores/st") && u.includes("v5/product-pages")) return res(200, catalogue([1, 2]));
      return undefined;
    });
    const resp = await compare();
    expect(resp.type).toBe("COMPARISON_RESULT");

    const r = await report();
    expect(r.blocked).toBeGreaterThanOrEqual(1);
    expect(r.firstBlock).toMatchObject({ status: 429 });
    expect(r.pausedUntil).toBeGreaterThan(Date.now());
    // Sökningarna avbröts direkt: högst så många som samtidighetsgränsen (2), inte alla 8
    expect(callsTo("v6/product-pages/search")).toBeLessThanOrEqual(2);

    // Ingen vara får visas som "saknas" bara för att den inte kunde kontrolleras
    const lookups = resp.data.stores.flatMap((s: any) => s.products.map((p: any) => p.lookup)).filter(Boolean);
    expect(lookups.length).toBeGreaterThan(0);
    expect(lookups.every((l: string) => ["blocked", "not_checked"].includes(l))).toBe(true);

    // Kretsen är öppen och sparad
    const budget = env.local.budgetState as any;
    expect(budget.circuit).toBe("open");
    expect(budget.blockedUntil - Date.now()).toBeGreaterThan(110_000); // Retry-After 120 s
  });

  it("nästa jämförelse under pausen skickar INGA anrop och visar pausmeddelande", async () => {
    route(4, (u) => (u.includes("v6/product-pages/search") ? res(429) : undefined));
    await compare();
    await report();
    fetchMock.mockClear();

    const resp = await compare();
    expect(resp.type).toBe("COMPARISON_ERROR");
    expect(resp.error).toMatch(/^BUDGET_PAUSED:\d+:blocked:429/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("spärr på första anropet (korgen) ger BLOCKED_HTTP och sedan paus", async () => {
    route(4, (u) => (u.includes("/carts/active") ? res(403) : undefined));
    const first = await compare();
    expect(first).toMatchObject({ type: "COMPARISON_ERROR", error: "BLOCKED_HTTP_403" });
    expect(fetchMock).toHaveBeenCalledTimes(1); // inget mer skickades

    fetchMock.mockClear();
    const second = await compare();
    expect(second.error).toMatch(/^BUDGET_PAUSED/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("alla sortimentsanrop spärrade → tydligt spärrfel, inte 'NO_STORE_DATA'", async () => {
    route(4, (u) => (u.includes("v5/product-pages") && !u.includes("/stores/home/") ? res(429) : undefined));
    // Hemmabutikens sortiment lyckas (behövs för korgen); övriga spärras vid första anropet
    const resp = await compare();
    expect(resp.type).toBe("COMPARISON_RESULT"); // hemmabutiken räcker som delresultat
    const r = await report();
    expect(r.blocked).toBeGreaterThanOrEqual(1);
  });

  it("butik vars sortiment misslyckades utesluts i stället för att visa 'allt saknas'", async () => {
    // 500-fel (ingen spärr) på en butiks sortiment
    route(4, (u) => (u.includes("/stores/st0/api/webproductpagews/v5") ? res(500) : undefined));
    const resp = await compare();
    expect(resp.data.stores.map((s: any) => s.storeId)).not.toContain("st0");
    const r = await report();
    expect(r.failedCatalogueStores).toBe(1);
    // och inga sökningar skickades för den butiken
    expect(callsTo("/stores/st0/api/webproductpagews/v6")).toBe(0);
  });
});
