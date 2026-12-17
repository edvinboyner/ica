import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { iframeLookupInMainWorld, readProductEntitiesInMainWorld } from "./mainWorld";
import type { SearchGroup } from "../utils/runPlanning";

/** Response-liknande mock. */
function res(status: number, body: unknown = {}, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    json: async () => {
      if (body === "BAD") throw new SyntaxError("Unexpected token");
      return body;
    },
  };
}

/** Ett söksvar med en produkt. */
const product = (over: Record<string, unknown> = {}) => ({
  productGroups: [
    {
      decoratedProducts: [
        { retailerProductId: "R1", available: true, price: { amount: "20.00" }, ...over },
      ],
    },
  ],
});

const group = (query = "Mjölk Arla", items = [{ retailerProductId: "R1", quantity: 1 }]): SearchGroup => ({
  storeId: "s1",
  query,
  items,
});
const FAST = { maxConcurrent: 2, minGapMs: 0 };

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("iframeLookupInMainWorld: statuskoder", () => {
  it("200 med träff → matched, pris och status 200", async () => {
    fetchMock.mockResolvedValue(res(200, product()));
    const [r] = await iframeLookupInMainWorld([group()], FAST);
    expect(r).toMatchObject({ status: 200, matched: true, price: 20, available: true, sharedCall: false });
    expect(r.at).toBeGreaterThan(0);
  });

  it("200 utan träff → matched=false (varan saknas på riktigt, inte spärrad)", async () => {
    fetchMock.mockResolvedValue(res(200, { productGroups: [{ decoratedProducts: [{ retailerProductId: "ANNAN" }] }] }));
    const [r] = await iframeLookupInMainWorld([group()], FAST);
    expect(r).toMatchObject({ status: 200, matched: false, available: false, price: null });
  });

  it.each([429, 403, 202])("%i registreras som status %i och matched=false", async (status) => {
    fetchMock.mockResolvedValue(res(status, product()));
    const [r] = await iframeLookupInMainWorld([group()], FAST);
    expect(r).toMatchObject({ status, matched: false, available: false });
  });

  it("fångar Retry-After och WAF-huvudet", async () => {
    fetchMock.mockResolvedValue(res(429, {}, { "retry-after": "120", "x-amzn-waf-action": "captcha" }));
    const [r] = await iframeLookupInMainWorld([group()], FAST);
    expect(r).toMatchObject({ retryAfterRaw: "120", waf: "captcha" });
  });

  it("200 med oläsbar body → status 0 (fel, inte saknas)", async () => {
    fetchMock.mockResolvedValue(res(200, "BAD"));
    const [r] = await iframeLookupInMainWorld([group()], FAST);
    expect(r).toMatchObject({ status: 0, matched: false });
    expect(r.at).toBeGreaterThan(0);
  });

  it("nätverksfel → status 0, kastar inte", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const [r] = await iframeLookupInMainWorld([group()], FAST);
    expect(r).toMatchObject({ status: 0, matched: false });
    expect(r.at).toBeGreaterThan(0);
  });

  it("500 → status 500 (fel), ingen spärr", async () => {
    fetchMock.mockResolvedValue(res(500));
    const [r] = await iframeLookupInMainWorld([group()], FAST);
    expect(r.status).toBe(500);
  });
});

describe("iframeLookupInMainWorld: spärrbrytare", () => {
  it("slutar skicka anrop efter första spärren; resten får at=0", async () => {
    fetchMock.mockResolvedValue(res(429));
    const groups = Array.from({ length: 5 }, (_, i) =>
      group(`Vara${i} X`, [{ retailerProductId: `R${i}`, quantity: 1 }])
    );
    const results = await iframeLookupInMainWorld(groups, { maxConcurrent: 1, minGapMs: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.at > 0)).toEqual([true, false, false, false, false]);
  });

  it("startar aldrig fler samtidiga än maxConcurrent innan spärren kommit", async () => {
    fetchMock.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return res(429);
    });
    const groups = Array.from({ length: 10 }, (_, i) =>
      group(`Vara${i} X`, [{ retailerProductId: `R${i}`, quantity: 1 }])
    );
    await iframeLookupInMainWorld(groups, { maxConcurrent: 2, minGapMs: 0 });
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(2);
  });
});

describe("iframeLookupInMainWorld: tempo och delade anrop", () => {
  it("håller högst maxConcurrent anrop samtidigt", async () => {
    let inFlight = 0;
    let peak = 0;
    fetchMock.mockImplementation(async () => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return res(200, product());
    });
    const groups = Array.from({ length: 8 }, (_, i) =>
      group(`Vara${i} X`, [{ retailerProductId: "R1", quantity: 1 }])
    );
    await iframeLookupInMainWorld(groups, { maxConcurrent: 2, minGapMs: 0 });
    expect(peak).toBeLessThanOrEqual(2);
    expect(fetchMock).toHaveBeenCalledTimes(8);
  });

  it("håller minsta avstånd mellan anropsstarter", async () => {
    const starts: number[] = [];
    fetchMock.mockImplementation(async () => {
      starts.push(Date.now());
      return res(200, product());
    });
    const groups = Array.from({ length: 4 }, (_, i) => group(`Vara${i} X`));
    await iframeLookupInMainWorld(groups, { maxConcurrent: 4, minGapMs: 40 });
    for (let i = 1; i < starts.length; i++) {
      expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(35); // marginal för timerjitter
    }
  });

  it("flera varor i en grupp delar ETT anrop; bara första äger det", async () => {
    fetchMock.mockResolvedValue(res(200, product()));
    const results = await iframeLookupInMainWorld(
      [group("Mjölk Arla", [
        { retailerProductId: "R1", quantity: 1 },
        { retailerProductId: "R2", quantity: 1 },
      ])],
      FAST
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.sharedCall)).toEqual([false, true]);
    expect(results[0].matched).toBe(true); // R1 finns i svaret
    expect(results[1]).toMatchObject({ matched: false, status: 200 }); // R2 saknas i svaret
  });

  it("kodar sökfrasen i URL:en", async () => {
    fetchMock.mockResolvedValue(res(200, product()));
    await iframeLookupInMainWorld([group("Mjölk Äpple")], FAST);
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain("/stores/s1/api/webproductpagews/v6/product-pages/search");
    expect(url).toContain(`q=${encodeURIComponent("Mjölk Äpple")}`);
  });
});

describe("iframeLookupInMainWorld: prisberäkning (karakterisering av befintligt beteende)", () => {
  const priced = (price: Record<string, unknown>, promotions: unknown[] = [], quantity = 1) => {
    fetchMock.mockResolvedValue(res(200, product({ price, promotions })));
    return iframeLookupInMainWorld([group("X Y", [{ retailerProductId: "R1", quantity }])], FAST).then((r) => r[0]);
  };

  it("tar det lägsta av hyllpris och kampanjpris (price.current)", async () => {
    expect((await priced({ amount: "20.00", current: { amount: "15.00" } })).price).toBe(15);
    expect((await priced({ amount: "20.00", current: { amount: "25.00" } })).price).toBe(20);
  });

  it("använder bara kampanjpriset om hyllpris saknas", async () => {
    expect((await priced({ current: { amount: "12.50" } })).price).toBe(12.5);
  });

  it('"2 för 23 kr" ger 11,50 per st när antalet räcker', async () => {
    const r = await priced({ amount: "15.00" }, [{ description: "2 för 23 kr", requiredProductQuantity: 2 }], 2);
    expect(r.price).toBe(11.5);
  });

  it('"2 för 23 kr" tillämpas inte när antalet är för litet', async () => {
    const r = await priced({ amount: "15.00" }, [{ description: "2 för 23 kr", requiredProductQuantity: 2 }], 1);
    expect(r.price).toBe(15);
  });

  it("hushållsgräns: maxDealUnits sätts bara när antalet överskrider den", async () => {
    const promo = [{ description: "2 för 23 kr -- Max 1 erbj/hushåll", requiredProductQuantity: 2 }];
    expect((await priced({ amount: "15.00" }, promo, 4)).maxDealUnits).toBe(2);
    expect((await priced({ amount: "15.00" }, promo, 2)).maxDealUnits).toBeUndefined();
  });

  it('"20 kr/st" slår hyllpriset', async () => {
    const r = await priced({ amount: "25.00" }, [{ description: "20 kr/st" }]);
    expect(r.price).toBe(20);
  });

  it("ej tillgänglig vara markeras available=false men har pris", async () => {
    fetchMock.mockResolvedValue(res(200, product({ available: false })));
    const [r] = await iframeLookupInMainWorld([group()], FAST);
    expect(r).toMatchObject({ matched: true, available: false, price: 20 });
  });

  it("träff utan något pris → price null och available=false", async () => {
    fetchMock.mockResolvedValue(res(200, product({ price: undefined })));
    const [r] = await iframeLookupInMainWorld([group()], FAST);
    expect(r).toMatchObject({ matched: true, price: null, available: false });
  });
});

describe("readProductEntitiesInMainWorld", () => {
  const setState = (state: unknown) => vi.stubGlobal("window", { __INITIAL_STATE__: state });

  it("löser varor ur sidans state utan några anrop", async () => {
    setState({ data: { products: { productEntities: { "p-1": { retailerProductId: "R1", name: "Mjölk" } } } } });
    const r = await readProductEntitiesInMainWorld(["p-1"], "s1", { maxSearches: 5, minGapMs: 0 });
    expect(r.entries[0]).toMatchObject({ retailerProductId: "R1", name: "Mjölk" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r.calls).toEqual([]);
  });

  it("maxSearches=0 ger inga anrop", async () => {
    setState({});
    await readProductEntitiesInMainWorld(["a", "b"], "s1", { maxSearches: 0, minGapMs: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("söker högst maxSearches varor, en i taget", async () => {
    setState({});
    let inFlight = 0;
    let peak = 0;
    fetchMock.mockImplementation(async () => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return res(200, { productGroups: [] });
    });
    const r = await readProductEntitiesInMainWorld(["a", "b", "c"], "s1", { maxSearches: 2, minGapMs: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(peak).toBe(1);
    expect(r.calls.map((c) => c.status)).toEqual([200, 200]);
  });

  it("avbryter efter första spärren", async () => {
    setState({});
    fetchMock.mockResolvedValue(res(429, {}, { "retry-after": "60" }));
    const r = await readProductEntitiesInMainWorld(["a", "b", "c"], "s1", { maxSearches: 3, minGapMs: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ kind: "entity_lookup", status: 429, retryAfterRaw: "60" });
  });

  it("202 räknas också som spärr", async () => {
    setState({});
    fetchMock.mockResolvedValue(res(202));
    const r = await readProductEntitiesInMainWorld(["a", "b"], "s1", { maxSearches: 2, minGapMs: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r.calls[0].status).toBe(202);
  });

  it("fyller i retailerProductId från sökträff", async () => {
    setState({});
    fetchMock.mockResolvedValue(
      res(200, { productGroups: [{ decoratedProducts: [{ productId: "a", retailerProductId: "RX", name: "Smör" }] }] })
    );
    const r = await readProductEntitiesInMainWorld(["a"], "s1", { maxSearches: 1, minGapMs: 0 });
    expect(r.entries[0]).toMatchObject({ retailerProductId: "RX", name: "Smör" });
  });
});
