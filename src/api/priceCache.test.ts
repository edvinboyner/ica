import { describe, expect, it } from "vitest";
import { DECORATED_TTL_MS, createPriceCache, type CacheStorage } from "./priceCache";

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

function setup(startAt = 1_000_000) {
  const storage = memoryStorage();
  const clock = { t: startAt };
  const cache = createPriceCache({ storage, now: () => clock.t });
  return { storage, clock, cache };
}

describe("prune", () => {
  it("tar bort utgångna poster och behåller färska", async () => {
    const { cache, clock, storage } = setup();
    await cache.putDecorated("OLD", [{ productId: "p1", item: { found: false } }]);
    clock.t += DECORATED_TTL_MS + 1;
    await cache.putDecorated("NEW", [{ productId: "p1", item: { found: false } }]);
    expect(await cache.prune()).toBe(1);
    expect(Object.keys(storage.data)).toEqual(["decCache:NEW"]);
  });

  it("städar bort gamla sortiments- och sökposter från äldre versioner, oavsett ålder", async () => {
    const { cache, storage } = setup();
    storage.data["catCache:A"] = { at: 1_000_000, products: [] };
    storage.data["srchCache:A"] = { "R1:1": { at: 1_000_000 } };
    expect(await cache.prune()).toBe(2);
    expect(Object.keys(storage.data)).toEqual([]);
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
    expect(cache.usage()).toEqual({ decoratedHits: 1, oldestAt: 1_000_000 });
    cache.resetUsage();
    expect(cache.usage()).toEqual({ decoratedHits: 0, oldestAt: null });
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
