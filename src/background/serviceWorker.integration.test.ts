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

/** Korg med fyra varor; de två första har antal 2 (så att flerköpserbjudanden kan gälla). */
const CART = {
  items: [
    { productId: "p-1", quantity: 2, price: { amount: "20.00" }, finalPrice: { amount: "20.00" } },
    { productId: "p-2", quantity: 2, price: { amount: "30.00" }, finalPrice: { amount: "30.00" } },
    { productId: "p-3", quantity: 1, price: { amount: "10.00" }, finalPrice: { amount: "10.00" } },
    { productId: "p-4", quantity: 1, price: { amount: "15.00" }, finalPrice: { amount: "15.00" } },
  ],
};
const NAMES: Record<string, string> = {
  "1": "Mjölk Arla",
  "2": "Smör Bregott",
  "3": "Kaffe Gevalia",
  "4": "Bröd Pågen",
  "5": "Ost Arla",
};
const SHELF: Record<string, number> = { "1": 20, "2": 30, "3": 10, "4": 15, "5": 50 };
/** Korgen som servern svarar med; testerna kan byta den mellan körningar. */
let cartNow: { items: Array<Record<string, unknown>> } = CART;
const cartOf = (ids: number[], quantity = 1) => ({
  items: ids.map((i) => ({
    productId: `p-${i}`,
    quantity,
    price: { amount: String(SHELF[String(i)]) },
    finalPrice: { amount: String(SHELF[String(i)]) },
  })),
});

/** Butikens position: hemmabutiken 0, "st0" 1, "st1" 2 … (ger olika priser per butik). */
const storeIndex = (storeId: string): number => (storeId === "home" ? 0 : Number(storeId.slice(2)) + 1);

type DecorateOpts = {
  /** Varor (nummer) som butiken inte säljer – de saknas i svaret */
  omit?: number[];
  /** Kampanjer per vara (nummer) */
  promos?: Record<number, Array<{ description: string; requiredProductQuantity?: number }>>;
};

/** Ett decorate-svar för de efterfrågade id:na, i samma form som ICA:s (observerade) svar. */
function decorateBody(url: string, init: { body: string }, opts: DecorateOpts = {}) {
  const storeId = url.match(/\/stores\/([^/]+)\//)![1];
  const ids: string[] = JSON.parse(init.body);
  return {
    products: ids
      .map((id) => Number(id.slice(2)))
      .filter((n) => !opts.omit?.includes(n))
      .map((n) => ({
        productId: `p-${n}`,
        retailerProductId: `R${n}`,
        name: NAMES[n],
        price: { amount: (SHELF[n] + (storeIndex(storeId) % 3)).toFixed(2) },
        available: true,
        promotions: (opts.promos?.[n] ?? []).map((p, i) => ({ promoId: `x${i}`, type: "OFFER", ...p })),
      })),
    missedPromotions: [],
    restrictedGroups: {},
  };
}

let env: ReturnType<typeof makeChrome>;
let fetchMock: ReturnType<typeof vi.fn>;
/** Räkna anrop per typ via URL. */
const callsTo = (part: string) => fetchMock.mock.calls.filter((c) => String(c[0]).includes(part)).length;
const DECORATE = "/api/webproductpagews/v6/products";
const isDecorate = (url: string) => url.includes(DECORATE);

/**
 * Standardrouter: allt lyckas. `override` får först välja svar (får ett andra argument
 * med fetch-anropets init, t.ex. kroppen). `decorate` styr innehållet i decorate-svaren.
 */
function route(
  stores: number,
  override?: (url: string, init: { body: string }) => ReturnType<typeof res> | undefined,
  decorate?: (storeId: string) => DecorateOpts
) {
  fetchMock.mockImplementation(async (input: unknown, init: { body: string }) => {
    const url = String(input);
    const o = override?.(url, init);
    if (o) return o;
    if (url.includes("/store/v1")) return res(200, makeStores(stores));
    if (url.includes("/carts/active")) return res(200, cartNow);
    if (isDecorate(url)) {
      const storeId = url.match(/\/stores\/([^/]+)\//)![1];
      return res(200, decorateBody(url, init, decorate?.(storeId)));
    }
    return res(404);
  });
}

beforeEach(async () => {
  vi.resetModules();
  env = makeChrome();
  fetchMock = vi.fn();
  vi.stubGlobal("chrome", env.chromeStub);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("window", {
    __INITIAL_STATE__: { session: { csrf: { token: "TEST-TOKEN" }, metadata: { assetVersion: "v1" } } },
  });
  cartNow = CART;
  env.local.storeId = "home"; // sätts i verkligheten av content-scriptet
  await import("./service-worker");
});
afterEach(async () => {
  // Handlern svarar innan dess finally-block (rapport, rensning av förlopp) är klart.
  // Vänta in det innan chrome-stubben tas bort, annars kastar den sista skrivningen.
  await vi.waitFor(() => expect(env.session.comparisonProgress).toBeUndefined());
  // Två körningar i samma test kan avsluta i omvänd ordning: ge nästa finally-block tid att bli klart.
  await new Promise((r) => setTimeout(r, 30));
  vi.unstubAllGlobals();
});

const compare = (storeId = "home") => env.send({ type: "GET_COMPARISON", zipCode: "12345", storeId });
/** Väntar in föregående körnings rapport och nollställer den, så att nästa report() ger den nya. */
const resetReport = async () => {
  await vi.waitFor(() => expect(env.session.callReport).toBeDefined());
  delete env.session.callReport;
};
const report = async () => {
  await vi.waitFor(() => expect(env.session.callReport).toBeDefined());
  return env.session.callReport as any;
};

describe("jämförelse med många butiker", () => {
  it("jämför alla butiker med ETT anrop per butik – och en omkörning kräver bara butikslista och korg", async () => {
    route(40);
    const first = await compare();
    expect(first.type).toBe("COMPARISON_RESULT");
    expect(first.data.stores).toHaveLength(40);

    const r1 = await report();
    expect(r1).toMatchObject({ storesCompared: 40, storesAvailable: 40, blocked: 0 });
    // butikslista 1 + korg 1 + prisuppslag 40 (ett per butik, hemmabutiken inkluderad)
    expect(callsTo("/store/v1")).toBe(1);
    expect(callsTo("/carts/active")).toBe(1);
    expect(callsTo(DECORATE)).toBe(40);
    expect(callsTo("v5/product-pages")).toBe(0); // inga sortimentsanrop längre
    expect(callsTo("v6/product-pages/search")).toBe(0); // inga per-vara-sökningar längre
    expect(r1.total).toBe(42);
    expect(r1.byKind).toMatchObject({ stores: 1, cart: 1, decorate: 40 });

    // Samma korg igen: prisuppslagen kommer från cachen.
    fetchMock.mockClear();
    delete env.session.callReport; // report() väntar annars inte på den nya rapporten
    const second = await compare();
    expect(second.type).toBe("COMPARISON_RESULT");
    expect(second.data.stores).toHaveLength(40);
    expect(callsTo(DECORATE)).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2); // butikslista + korg
    const r2 = await report();
    expect(r2.cache).toMatchObject({ decoratedHits: 40 * 4 });
    // Priserna är desamma som i den första körningen.
    expect(second.data.stores.map((x: any) => x.totalPrice)).toEqual(
      first.data.stores.map((x: any) => x.totalPrice)
    );
  });

  it("skickar korgens alla productId i varje anrop, med CSRF-huvuden och PUT", async () => {
    route(3);
    await compare();
    const calls = fetchMock.mock.calls.filter((c) => isDecorate(String(c[0])));
    expect(calls).toHaveLength(3);
    for (const [, init] of calls) {
      expect(init.method).toBe("PUT");
      expect(JSON.parse(init.body)).toEqual(["p-1", "p-2", "p-3", "p-4"]);
      expect(init.headers).toMatchObject({
        "X-CSRF-TOKEN": "TEST-TOKEN",
        "ecom-request-source": "web",
        "ecom-request-source-version": "v1",
      });
    }
  });

  it("namn och retailerProductId kommer från prisuppslaget (inga sortimentsanrop för korgen)", async () => {
    route(2);
    const resp = await compare();
    expect(resp.data.cartItems.map((i: any) => [i.name, i.retailerProductId])).toEqual([
      ["Mjölk Arla", "R1"],
      ["Smör Bregott", "R2"],
      ["Kaffe Gevalia", "R3"],
      ["Bröd Pågen", "R4"],
    ]);
    expect(callsTo("v5/product-pages")).toBe(0);
  });

  it("kampanjer i en ANNAN butik räknas in (2 för 30 kr vid antal 2)", async () => {
    route(3, undefined, (sid) =>
      sid === "st1" ? { promos: { 1: [{ description: "2 för 30 kr", requiredProductQuantity: 2 }] } } : {}
    );
    const resp = await compare();
    const st1 = resp.data.stores.find((s: any) => s.storeId === "st1");
    const p1 = st1.products.find((p: any) => p.productId === "p-1");
    expect(p1).toMatchObject({ price: 15, ordinaryPrice: 22, available: true }); // hyllpris 20+2
    // 2×15 + 2×(30+2) + 10+2 + 15+2 = 30 + 64 + 12 + 17
    expect(st1.totalPrice).toBeCloseTo(123, 5);
  });

  it("en vara som butiken inte säljer markeras 'saknas' och butiken rankas som ofullständig", async () => {
    route(3, undefined, (sid) => (sid === "st0" ? { omit: [4] } : {}));
    const resp = await compare();
    const st0 = resp.data.stores.find((s: any) => s.storeId === "st0");
    expect(st0.availableCount).toBe(3);
    expect(st0.products.find((p: any) => p.productId === "p-4")).toMatchObject({
      available: false,
      lookup: "no_match",
    });
    expect(resp.data.stores[resp.data.stores.length - 1].storeId).toBe("st0");
    expect(resp.data.cheapestStoreId).not.toBe("st0");
  });

  it("sparar inte spärrade svar i cachen", async () => {
    route(4, (u) => (isDecorate(u) && u.includes("/stores/st1/") ? res(429, {}, { "retry-after": "120" }) : undefined));
    await compare();
    const keys = Object.keys(env.local).filter((k) => k.startsWith("decCache:"));
    expect(keys).toContain("decCache:home");
    expect(keys).not.toContain("decCache:st1"); // spärrad butik: inget sparas
    // Det som sparas är rådata (hyllpris + kampanjer), aldrig ett utfall
    const home = env.local["decCache:home"] as Record<string, any>;
    expect(home["p-1"]).toMatchObject({ found: true, raw: { regular: expect.any(String), available: true } });
  });

  it("loggar alla anrop löpande i storage.local", async () => {
    route(4);
    await compare();
    await report();
    const log = env.local.callLog as any[];
    expect(log.length).toBe(fetchMock.mock.calls.length);
    expect(log.every((r) => r.outcome === "ok")).toBe(true);
    expect(log.filter((r) => r.kind === "decorate")).toHaveLength(4);
  });

  it("rapporterar varor där korgpriset är lägre än uppslaget (t.ex. Stammis)", async () => {
    // p-3 kostar 10 på hyllan men 8 i korgen (medlemspris som decorate inte visar)
    fetchMock.mockImplementation(async (input: unknown, init: { body: string }) => {
      const url = String(input);
      if (url.includes("/store/v1")) return res(200, makeStores(2));
      if (url.includes("/carts/active"))
        return res(200, {
          items: CART.items.map((i) =>
            i.productId === "p-3" ? { ...i, finalPrice: { amount: "8.00" } } : i
          ),
        });
      if (isDecorate(url)) return res(200, decorateBody(url, init));
      return res(404);
    });
    await compare();
    const r = await report();
    expect(r.priceGapItems).toBe(1);
  });

  it("utan ICA-flik: tydligt fel och inga prisanrop", async () => {
    route(3);
    env.chromeStub.tabs.query = async () => [];
    const resp = await compare();
    expect(resp).toMatchObject({ type: "COMPARISON_ERROR", error: "NO_ICA_TAB" });
    expect(callsTo(DECORATE)).toBe(0);
  });
});

/** Alla decorate-anrop hittills: butik + id-lista, i den ordning de skickades. */
const decorateCalls = () =>
  fetchMock.mock.calls
    .filter((c) => isDecorate(String(c[0])))
    .map((c) => ({
      storeId: String(c[0]).match(/\/stores\/([^/]+)\//)![1],
      ids: JSON.parse(c[1].body) as string[],
    }));
/** Tar bort alla sparade prisuppslag men behåller historik och ranking. */
const wipePriceCache = () => {
  for (const k of Object.keys(env.local)) if (k.startsWith("decCache:")) delete env.local[k];
};

describe("återanvändning av sparade priser", () => {
  it("ändrad mängd i korgen kräver INGA nya prisanrop (cachen håller rådata)", async () => {
    route(6);
    cartNow = cartOf([1, 2, 3], 1);
    await compare();
    expect(callsTo(DECORATE)).toBe(6);

    // Samma varor, men nu 3 av vara 1 och 2 av vara 2: priset räknas om lokalt.
    fetchMock.mockClear();
    await resetReport();
    cartNow = {
      items: [
        { productId: "p-1", quantity: 3, price: { amount: "20" }, finalPrice: { amount: "20" } },
        { productId: "p-2", quantity: 2, price: { amount: "30" }, finalPrice: { amount: "30" } },
        { productId: "p-3", quantity: 1, price: { amount: "10" }, finalPrice: { amount: "10" } },
      ],
    };
    const resp = await compare();
    expect(resp.type).toBe("COMPARISON_RESULT");
    expect(callsTo(DECORATE)).toBe(0);
    const home = resp.data.stores.find((x: any) => x.storeId === "home");
    expect(home.totalPrice).toBeCloseTo(3 * 20 + 2 * 30 + 10, 5);
  });

  it("kampanj som kräver antal 2 gäller först när antalet nås – utan nytt anrop", async () => {
    route(3, undefined, () => ({
      promos: { 1: [{ description: "2 för 30 kr", requiredProductQuantity: 2 }] },
    }));
    cartNow = cartOf([1], 1);
    const one = await compare();
    expect(one.data.stores[0].products[0].price).toBe(20); // antal 1: hyllpris

    fetchMock.mockClear();
    await resetReport();
    cartNow = cartOf([1], 2);
    const two = await compare();
    expect(callsTo(DECORATE)).toBe(0);
    const home = two.data.stores.find((x: any) => x.storeId === "home");
    expect(home.products[0].price).toBe(15); // antal 2: "2 för 30 kr"
  });

  it("fyller upp anropet med varor ur historiken – utan extra anrop – och de är sedan gratis", async () => {
    route(4);
    cartNow = cartOf([1, 2], 1);
    await compare();
    expect(decorateCalls()).toHaveLength(4);
    expect(decorateCalls().every((c) => c.ids.length === 2)).toBe(true); // första gången: inget att fylla upp med

    // Rensa prisuppslagen men behåll historiken, och byt korg till bara vara 3.
    wipePriceCache();
    fetchMock.mockClear();
    await resetReport();
    cartNow = cartOf([3], 1);
    await compare();
    const second = decorateCalls();
    expect(second).toHaveLength(4); // fortfarande ETT anrop per butik
    for (const c of second) {
      expect(c.ids[0]).toBe("p-3"); // korgens vara först
      expect(c.ids.slice(1).sort()).toEqual(["p-1", "p-2"]); // fyllnad ur historiken
    }

    // Nu läggs vara 1 i korgen: den hämtades redan som fyllnad → inga prisanrop alls.
    fetchMock.mockClear();
    await resetReport();
    cartNow = cartOf([1, 3], 1);
    const third = await compare();
    expect(third.type).toBe("COMPARISON_RESULT");
    expect(callsTo(DECORATE)).toBe(0);
    expect(third.data.stores).toHaveLength(4);
  });

  it("fyllnadsvaror syns aldrig i jämförelsen och räknas inte som 'saknas'", async () => {
    route(3, undefined, (sid) => (sid === "st0" ? { omit: [1] } : {})); // st0 säljer inte vara 1
    cartNow = cartOf([1, 2], 1);
    await compare();
    wipePriceCache();
    await resetReport();
    cartNow = cartOf([3], 1);
    const resp = await compare();
    for (const st of resp.data.stores) expect(st.products.map((p: any) => p.productId)).toEqual(["p-3"]);
    const r = await report();
    expect(r.noMatch).toBe(0);
    // men butikens "säljer inte"-svar för fyllnadsvaran är sparat
    expect((env.local["decCache:st0"] as any)["p-1"]).toMatchObject({ found: false });
  });

  it("tomt 200-svar för ett anrop med många id är misstänkt: butiken räknas som fel och sparas inte", async () => {
    // t.ex. ändrat svarsformat – får inte låta hela butiken se tom ut ("allt saknas") i 6 timmar
    route(3, (u) => (isDecorate(u) && u.includes("/stores/st0/") ? res(200, { products: [] }) : undefined));
    const resp = await compare(); // korgen har 4 varor
    expect(resp.data.stores.map((x: any) => x.storeId)).not.toContain("st0");
    expect(resp.data.pendingStores).toEqual([expect.objectContaining({ storeId: "st0", reason: "error" })]);
    expect(env.local["decCache:st0"]).toBeUndefined();
  });

  it("tomt svar för en korg med bara en vara är legitimt (butiken säljer den inte)", async () => {
    route(3, undefined, (sid) => (sid === "st0" ? { omit: [1] } : {}));
    cartNow = cartOf([1], 1);
    const resp = await compare();
    const st0 = resp.data.stores.find((x: any) => x.storeId === "st0");
    expect(st0.products[0]).toMatchObject({ available: false, lookup: "no_match" });
    expect(resp.data.pendingStores).toEqual([]);
  });

  it("fyllnad läggs aldrig till i en butik som redan har allt i cachen (inga anrop alls)", async () => {
    route(3);
    cartNow = cartOf([1, 2], 1);
    await compare();
    fetchMock.mockClear();
    await resetReport();
    await compare();
    expect(callsTo(DECORATE)).toBe(0);
  });
});

describe("delresultat och ej jämförda butiker", () => {
  /** Alla värden som service workern skrivit till session-nyckeln `comparisonPartial`. */
  function capturePartials() {
    const seen: any[] = [];
    const set = env.chromeStub.storage.session.set;
    env.chromeStub.storage.session.set = (o: Record<string, unknown>, cb?: () => void) => {
      if (o.comparisonPartial) seen.push(JSON.parse(JSON.stringify(o.comparisonPartial)));
      return set(o, cb);
    };
    return seen;
  }

  it("publicerar delresultat medan körningen pågår och städar efteråt", async () => {
    route(14);
    const partials = capturePartials();
    const resp = await compare();
    expect(resp.data.stores).toHaveLength(14);
    // 14 anrop i batchar om 6 → minst tre delresultat; antalet jämförda växer
    expect(partials.length).toBeGreaterThanOrEqual(3);
    const sizes = partials.map((p) => p.result.stores.length);
    expect([...sizes].sort((a, b) => a - b)).toEqual(sizes);
    expect(sizes[sizes.length - 1]).toBe(14);
    for (const p of partials) {
      expect(p.result.storesTotal).toBe(14);
      expect(p.result.stores.length + p.result.pendingStores.length).toBe(14);
    }
    await vi.waitFor(() => expect(env.session.comparisonPartial).toBeUndefined());
  });

  it("cachade butiker visas direkt som delresultat innan första anropet", async () => {
    route(6);
    await compare(); // fyller cachen för alla 6
    // en ny vara i korgen kräver nya anrop till alla – men de gamla varorna är cachade
    fetchMock.mockClear();
    await resetReport();
    cartNow = cartOf([1, 2, 3, 4, 5], 1);
    const partials = capturePartials();
    await compare();
    // Första delresultatet byggs före anropen; där finns redan alla butiker (med de cachade varorna)
    expect(partials[0].result.storesTotal).toBe(6);
    expect(partials[0].result.stores.length).toBe(6);
  });

  it("spärr mitt i: resultatet listar vilka butiker som inte jämförts, och varför", async () => {
    let n = 0;
    route(10, (u) => {
      if (!isDecorate(u)) return undefined;
      n += 1;
      return n > 3 ? res(405, "", { "x-amzn-waf-action": "captcha" }) : undefined;
    });
    const resp = await compare();
    expect(resp.type).toBe("COMPARISON_RESULT");
    const { stores, pendingStores, storesTotal } = resp.data;
    expect(storesTotal).toBe(10);
    expect(stores.length + pendingStores.length).toBe(10);
    expect(pendingStores.length).toBeGreaterThan(0);
    // Ingen butik finns i båda listorna
    const ids = new Set(stores.map((x: any) => x.storeId));
    expect(pendingStores.every((x: any) => !ids.has(x.storeId))).toBe(true);
    // Orsaken är angiven: spärrad eller inte hunnen
    expect(pendingStores.every((x: any) => ["blocked", "not_reached"].includes(x.reason))).toBe(true);
    expect(pendingStores.some((x: any) => x.reason === "blocked")).toBe(true);
    expect(pendingStores[0]).toMatchObject({ storeName: expect.any(String), storeFormat: expect.any(String) });
  });

  it("omkörning efter spärren hämtar bara de butiker som saknas", async () => {
    let blockFrom: number | null = 4;
    let n = 0;
    route(10, (u) => {
      if (!isDecorate(u)) return undefined;
      n += 1;
      return blockFrom !== null && n >= blockFrom ? res(405, "", { "x-amzn-waf-action": "captcha" }) : undefined;
    });
    const first = await compare();
    const done = first.data.stores.length;
    expect(done).toBeLessThan(10);

    // Spärren är över (budgeten nollställs här – i verkligheten efter pausen)
    delete env.local.budgetState;
    blockFrom = null;
    fetchMock.mockClear();
    await resetReport();
    const second = await compare();
    expect(second.data.stores).toHaveLength(10);
    expect(second.data.pendingStores).toEqual([]);
    expect(callsTo(DECORATE)).toBe(10 - done); // bara de som saknades
  });

  it("utan ICA-flik visas det som finns i cachen i stället för ett fel", async () => {
    route(5);
    await compare();
    delete env.local["decCache:st2"]; // en butik saknar uppgifter
    delete env.local["decCache:st3"];
    env.chromeStub.tabs.query = async () => [];
    await resetReport();
    fetchMock.mockClear();
    const resp = await compare();
    expect(resp.type).toBe("COMPARISON_RESULT");
    expect(resp.data.stores).toHaveLength(3);
    expect(resp.data.pendingStores.map((x: any) => x.storeId).sort()).toEqual(["st2", "st3"]);
    expect(resp.data.pendingStores.every((x: any) => x.reason === "not_reached")).toBe(true);
    expect(callsTo(DECORATE)).toBe(0);
    expect((await report()).searchSkipped).toBe(true);
  });
});

describe("butiksordning från förra jämförelsen", () => {
  it("de billigaste butikerna hämtas först nästa gång (hemmabutiken alltid först)", async () => {
    route(8);
    const first = await compare();
    const cheapOrder: string[] = first.data.stores.map((x: any) => x.storeId);
    expect(env.local.storeRanking).toEqual(expect.arrayContaining(cheapOrder));

    wipePriceCache();
    fetchMock.mockClear();
    await resetReport();
    await compare();
    const order = decorateCalls().map((c) => c.storeId);
    expect(order[0]).toBe("home");
    // Övriga butiker hämtas i den ordning de rankades (billigast först)
    expect(order).toEqual(["home", ...cheapOrder.filter((id) => id !== "home")]);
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
  it("slutar efter första 429, markerar varor som spärrade (inte saknade) och pausar", async () => {
    // Hemmabutiken går bra, men butik st0 spärras: butikerna efter hinner inte kontrolleras.
    route(5, (u) => (isDecorate(u) && !u.includes("/stores/home/") ? res(429, {}, { "retry-after": "120" }) : undefined));
    const resp = await compare();
    expect(resp.type).toBe("COMPARISON_RESULT"); // hemmabutiken räcker som delresultat

    const r = await report();
    expect(r.blocked).toBeGreaterThanOrEqual(1);
    expect(r.firstBlock).toMatchObject({ status: 429 });
    expect(r.pausedUntil).toBeGreaterThan(Date.now());
    // Anropen avbröts direkt: hemmabutiken + högst så många som samtidighetsgränsen (2)
    expect(callsTo(DECORATE)).toBeLessThanOrEqual(3);

    // Spärrade butiker utelämnas hellre än att visa "allt saknas"; ingen vara får se saknad ut
    const lookups = resp.data.stores.flatMap((s: any) => s.products.map((p: any) => p.lookup)).filter(Boolean);
    expect(lookups.every((l: string) => ["blocked", "not_checked"].includes(l))).toBe(true);

    // Kretsen är öppen och sparad
    const budget = env.local.budgetState as any;
    expect(budget.circuit).toBe("open");
    expect(budget.blockedUntil - Date.now()).toBeGreaterThan(110_000); // Retry-After 120 s
  });

  it("405 + captcha mitt i körningen (som i den verkliga loggen) stoppar och pausar direkt", async () => {
    // Verkligt förlopp 2026-12-17: 45 anrop gick bra, sedan svarade ICA 405 med waf=captcha.
    // Förut räknades 405 som vanligt fel, så tillägget skickade ytterligare 20 anrop in i captchan.
    let n = 0;
    route(30, (u) => {
      if (!isDecorate(u)) return undefined;
      n += 1;
      return n > 10 ? res(405, "", { "x-amzn-waf-action": "captcha" }) : undefined;
    });
    const resp = await compare();
    expect(resp.type).toBe("COMPARISON_RESULT"); // de första butikerna räcker som delresultat
    expect(resp.data.stores.length).toBeLessThanOrEqual(10);

    const r = await report();
    expect(r.blocked).toBeGreaterThanOrEqual(1);
    expect(r.firstBlock).toMatchObject({ status: 405 });
    expect(r.pausedUntil).toBeGreaterThan(Date.now());
    // Stannade vid första 405 (högst samtidighetsgränsen 2), skickade inte alla 29 butiker
    expect(callsTo(DECORATE)).toBeLessThanOrEqual(12);
    expect((env.local.budgetState as any).circuit).toBe("open");
    // Inget 405-svar får hamna i cachen
    const cached = Object.values(env.local.decCache ?? {});
    expect(cached).toEqual([]);
  });

  it("nästa jämförelse under pausen skickar INGA anrop och visar pausmeddelande", async () => {
    route(4, (u) => (isDecorate(u) ? res(429) : undefined));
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

  it("spärr redan på hemmabutikens prisuppslag → paus (ingen jämförelse att visa)", async () => {
    route(4, (u) => (isDecorate(u) ? res(429, {}, { "retry-after": "60" }) : undefined));
    const resp = await compare();
    expect(resp.type).toBe("COMPARISON_ERROR");
    expect(resp.error).toMatch(/^BLOCKED_HTTP_429|^BUDGET_PAUSED/);
    expect((env.local.budgetState as any).circuit).toBe("open");
  });

  it("CSRF-fel (403 + ecom-csrf-failure) är INTE en spärr: ingen paus, tydligt fel", async () => {
    route(4, (u) => (isDecorate(u) ? res(403, "", { "ecom-csrf-failure": "true" }) : undefined));
    const resp = await compare();
    expect(resp).toMatchObject({ type: "COMPARISON_ERROR", error: "ICA_TOKEN_STALE" });
    expect(callsTo(DECORATE)).toBeLessThanOrEqual(2); // stannar direkt (högst samtidighetsgränsen)
    expect((env.local.budgetState as any).circuit).not.toBe("open");
    // Nästa försök (efter att fliken laddats om) kan köra direkt – ingen paus.
    fetchMock.mockClear();
    route(4);
    const again = await compare();
    expect(again.type).toBe("COMPARISON_RESULT");
  });

  it("butik vars prisuppslag misslyckades (500) utesluts i stället för att visa 'allt saknas'", async () => {
    route(4, (u) => (isDecorate(u) && u.includes("/stores/st0/") ? res(500) : undefined));
    const resp = await compare();
    expect(resp.data.stores.map((s: any) => s.storeId)).not.toContain("st0");
    expect(resp.data.stores).toHaveLength(3);
    const r = await report();
    expect(r.failedCatalogueStores).toBe(1);
  });
});
