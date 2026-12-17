import { describe, expect, it } from "vitest";
import {
  CATALOGUE_TTL_MS,
  DECORATED_TTL_MS,
  SEARCH_TTL_MS,
  compactProduct,
  createPriceCache,
  expandProduct,
  isCacheableLookup,
  searchKey,
  type CacheStorage,
} from "./priceCache";
import type { Product } from "./types";

/** Lagring i minnet med samma form som chrome.storage.local. */
function memoryStorage(): CacheStorage & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = {};
  return {
    data,
    async get(keys) {
      if (keys === null) return { ...data };
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((k) => k in data).map((k) => [k, data[k]]));
    },
    async set(items) {
      Object.assign(data, JSON.parse(JSON.stringify(items))); // som riktig lagring: kopia
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete data[k];
    },
  };
}

const product = (id: string, amount: string, current?: string): Product => ({
  productId: `p-${id}`,
  retailerProductId: `R${id}`,
  name: `Vara ${id}`,
  price: { amount, currency: "SEK", ...(current ? { current: { amount: current } } : {}) },
});

function setup(startAt = 1_000_000) {
  const storage = memoryStorage();
  const clock = { t: startAt };
  const cache = createPriceCache({ storage, now: () => clock.t });
  return { storage, clock, cache };
}

describe("compactProduct / expandProduct", () => {
  it("bevarar de fält prisberäkningen använder", () => {
    const p: Product = {
      ...product("1", "30.00", "20.00"),
      promoPrice: { amount: "18.00", currency: "SEK" },
      imageUrl: "x",
    };
    const back = expandProduct(compactProduct(p));
    expect(back.productId).toBe("p-1");
    expect(back.retailerProductId).toBe("R1");
    expect(back.name).toBe("Vara 1");
    expect(back.price?.amount).toBe("30.00");
    expect(back.price?.current?.amount).toBe("20.00");
    expect(back.promoPrice?.amount).toBe("18.00");
    expect(back.imageUrl).toBeUndefined(); // används inte i jämförelsen
  });

  it("klarar vara utan pris och utan retailerProductId", () => {
    const back = expandProduct(compactProduct({ productId: "x", name: "N" }));
    expect(back.price).toBeUndefined();
    expect(back.retailerProductId).toBeUndefined();
  });
});

describe("sortimentscache", () => {
  const cat = { products: [product("1", "10.00"), product("2", "20.00", "15.00")], failedCalls: 0, lihpAdded: 3 };

  it("ger träff inom livslängden och miss efter", async () => {
    const { cache, clock } = setup();
    await cache.putCatalogue("A", cat);
    clock.t += CATALOGUE_TTL_MS - 1;
    const hit = await cache.getCatalogue("A");
    expect(hit?.products).toHaveLength(2);
    expect(hit?.lihpAdded).toBe(3);
    clock.t += 2;
    expect(await cache.getCatalogue("A")).toBeNull();
  });

  it("håller butikerna isär (priser skiljer sig mellan butiker)", async () => {
    const { cache } = setup();
    await cache.putCatalogue("A", cat);
    await cache.putCatalogue("B", { ...cat, products: [product("1", "99.00")] });
    expect((await cache.getCatalogue("A"))?.products[0].price?.amount).toBe("10.00");
    expect((await cache.getCatalogue("B"))?.products[0].price?.amount).toBe("99.00");
    expect(await cache.getCatalogue("C")).toBeNull();
  });

  it("sparar inte ofullständiga eller tomma sortiment", async () => {
    const { cache, storage } = setup();
    await cache.putCatalogue("A", { ...cat, failedCalls: 1 });
    await cache.putCatalogue("B", { ...cat, products: [] });
    expect(Object.keys(storage.data)).toHaveLength(0);
  });

  it("räknar träffar och äldsta tidpunkt", async () => {
    const { cache, clock } = setup(1000);
    await cache.putCatalogue("A", cat);
    clock.t = 5000;
    await cache.putCatalogue("B", cat);
    clock.t = 6000;
    await cache.getCatalogue("A");
    await cache.getCatalogue("B");
    expect(cache.usage()).toEqual({ catalogueHits: 2, searchHits: 0, decoratedHits: 0, oldestAt: 1000 });
    cache.resetUsage();
    expect(cache.usage().catalogueHits).toBe(0);
  });

  it("ogiltigförklarar poster om klockan gått bakåt", async () => {
    const { cache, clock } = setup(10_000);
    await cache.putCatalogue("A", cat);
    clock.t = 5_000;
    expect(await cache.getCatalogue("A")).toBeNull();
  });
});

describe("sökcache", () => {
  const found = { price: 12, available: true, lookup: "found" as const };

  it("nyckeln innehåller antal (flerköpserbjudande ger olika pris)", async () => {
    const { cache } = setup();
    await cache.putSearches("A", [{ retailerProductId: "R1", quantity: 2, result: found }]);
    const hit = await cache.getSearches("A", [
      { retailerProductId: "R1", quantity: 2 },
      { retailerProductId: "R1", quantity: 3 },
    ]);
    expect(hit.get(searchKey("R1", 2))).toEqual(found);
    expect(hit.has(searchKey("R1", 3))).toBe(false);
  });

  it("sparar träff och verkligt 'saknas', men aldrig spärr, fel eller ej kontrollerad", async () => {
    const { cache } = setup();
    const base = { price: null, available: false };
    await cache.putSearches("A", [
      { retailerProductId: "R1", quantity: 1, result: found },
      { retailerProductId: "R2", quantity: 1, result: { ...base, lookup: "no_match" } },
      { retailerProductId: "R3", quantity: 1, result: { ...base, lookup: "blocked" } },
      { retailerProductId: "R4", quantity: 1, result: { ...base, lookup: "error" } },
      { retailerProductId: "R5", quantity: 1, result: { ...base, lookup: "not_checked" } },
    ]);
    const got = await cache.getSearches(
      "A",
      ["R1", "R2", "R3", "R4", "R5"].map((r) => ({ retailerProductId: r, quantity: 1 }))
    );
    expect([...got.keys()].sort()).toEqual([searchKey("R1", 1), searchKey("R2", 1)]);
    expect(isCacheableLookup("blocked")).toBe(false);
  });

  it("behåller äldre poster när nya läggs till och förfaller efter livslängden", async () => {
    const { cache, clock } = setup();
    await cache.putSearches("A", [{ retailerProductId: "R1", quantity: 1, result: found }]);
    clock.t += SEARCH_TTL_MS - 10;
    await cache.putSearches("A", [{ retailerProductId: "R2", quantity: 1, result: found }]);
    clock.t += 20; // R1 har nu gått ut, R2 inte
    const got = await cache.getSearches("A", [
      { retailerProductId: "R1", quantity: 1 },
      { retailerProductId: "R2", quantity: 1 },
    ]);
    expect([...got.keys()]).toEqual([searchKey("R2", 1)]);
  });

  it("samtidiga skrivningar tappar inga poster", async () => {
    const { cache } = setup();
    await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        cache.putSearches("A", [{ retailerProductId: `R${i}`, quantity: 1, result: found }])
      )
    );
    const got = await cache.getSearches(
      "A",
      [1, 2, 3, 4, 5].map((i) => ({ retailerProductId: `R${i}`, quantity: 1 }))
    );
    expect(got.size).toBe(5);
  });

  it("håller butikerna isär", async () => {
    const { cache } = setup();
    await cache.putSearches("A", [{ retailerProductId: "R1", quantity: 1, result: found }]);
    expect((await cache.getSearches("B", [{ retailerProductId: "R1", quantity: 1 }])).size).toBe(0);
  });
});

describe("prune", () => {
  it("tar bort utgångna poster och behåller färska", async () => {
    const { cache, clock, storage } = setup();
    const found = { price: 1, available: true, lookup: "found" as const };
    await cache.putCatalogue("OLD", { products: [product("1", "1.00")], failedCalls: 0, lihpAdded: 0 });
    await cache.putSearches("OLD", [{ retailerProductId: "R1", quantity: 1, result: found }]);
    clock.t += CATALOGUE_TTL_MS + 1;
    await cache.putCatalogue("NEW", { products: [product("1", "1.00")], failedCalls: 0, lihpAdded: 0 });
    const removed = await cache.prune();
    expect(removed).toBe(2);
    expect(Object.keys(storage.data)).toEqual(["catCache:NEW"]);
  });

  it("rör inte andra nycklar i lagringen (budget, logg)", async () => {
    const { cache, storage } = setup();
    storage.data.budgetState = { x: 1 };
    storage.data.callLog = [1, 2];
    await cache.prune();
    expect(Object.keys(storage.data).sort()).toEqual(["budgetState", "callLog"]);
  });
});

describe("prisuppslagscache (decorate)", () => {
  const rawProduct = {
    productId: "p1",
    retailerProductId: "R1",
    name: "Vara 1",
    regular: "20.00",
    available: true,
    promotions: [{ description: "2 för 30 kr", requiredQty: 2 }],
  };

  it("sparar RÅDATA per butik och vara (inte priset för ett visst antal)", async () => {
    const { cache } = setup();
    await cache.putDecorated("A", [{ productId: "p1", item: { found: true, raw: rawProduct } }]);
    const hit = await cache.getDecorated("A", ["p1", "p2"]);
    expect([...hit.keys()]).toEqual(["p1"]);
    expect(hit.get("p1")).toEqual({ found: true, raw: rawProduct });
    // en annan butik delar inte posten
    expect((await cache.getDecorated("B", ["p1"])).size).toBe(0);
    expect(cache.usage().decoratedHits).toBe(1);
  });

  it("minns att butiken inte säljer varan (found: false)", async () => {
    const { cache } = setup();
    await cache.putDecorated("A", [{ productId: "p9", item: { found: false } }]);
    expect((await cache.getDecorated("A", ["p9"])).get("p9")).toEqual({ found: false });
  });

  it("track: false räknas inte som cacheanvändning", async () => {
    const { cache } = setup();
    await cache.putDecorated("A", [{ productId: "p1", item: { found: true, raw: rawProduct } }]);
    await cache.getDecorated("A", ["p1"], { track: false });
    expect(cache.usage().decoratedHits).toBe(0);
    expect(cache.usage().oldestAt).toBeNull();
  });

  it("utgångna poster används inte och rensas av prune", async () => {
    const { cache, clock, storage } = setup();
    await cache.putDecorated("A", [{ productId: "p1", item: { found: true, raw: rawProduct } }]);
    clock.t += DECORATED_TTL_MS + 1;
    expect((await cache.getDecorated("A", ["p1"])).size).toBe(0);
    await cache.prune();
    expect(storage.data["decCache:A"]).toBeUndefined();
  });

  it("nya poster skriver inte över andra varor i samma butik", async () => {
    const { cache } = setup();
    await cache.putDecorated("A", [{ productId: "p1", item: { found: true, raw: rawProduct } }]);
    await cache.putDecorated("A", [{ productId: "p2", item: { found: false } }]);
    expect([...(await cache.getDecorated("A", ["p1", "p2"])).keys()].sort()).toEqual(["p1", "p2"]);
  });
});
