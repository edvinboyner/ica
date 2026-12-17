import { describe, expect, it } from "vitest";
import { groupPending, summarizeResult } from "./resultSummary";
import type { ComparisonResult, PendingStore, StorePrice } from "../api/types";

const sp = (id: string, name: string, totalPrice: number): StorePrice => ({
  storeId: id,
  storeName: name,
  storeFormat: "maxi",
  products: [],
  totalPrice,
  availableCount: 1,
});
const pending = (id: string, name: string, reason: PendingStore["reason"]): PendingStore => ({
  storeId: id,
  storeName: name,
  storeFormat: "nara",
  reason,
});

const base = (over: Partial<ComparisonResult> = {}): ComparisonResult => ({
  cartItems: [],
  stores: [sp("home", "Hem", 100), sp("a", "A", 80)],
  currentStoreId: "home",
  cheapestStoreId: "a",
  savingVsCurrent: 20,
  actualCartTotal: 100,
  ...over,
});

describe("summarizeResult", () => {
  it("äldre resultat utan pendingStores räknas som fullständiga", () => {
    const s = summarizeResult(base());
    expect(s).toMatchObject({ total: 2, compared: 2, pending: 0, isPartial: false, saving: 20 });
    expect(s.cheapest).toMatchObject({ storeName: "A", totalPrice: 80 });
  });

  it("delresultat: räknar jämförda och återstående och är markerat som delvis", () => {
    const s = summarizeResult(
      base({
        storesTotal: 5,
        pendingStores: [pending("x", "X", "blocked"), pending("y", "Y", "not_reached"), pending("z", "Z", "not_reached")],
      })
    );
    expect(s).toMatchObject({ total: 5, compared: 2, pending: 3, isPartial: true });
    expect(s.byReason).toEqual({ blocked: 1, error: 0, not_reached: 2 });
  });

  it("ingen jämförd butik har alla varor → ingen billigast och ingen besparing", () => {
    const s = summarizeResult(base({ stores: [sp("home", "Hem", 100)], cheapestStoreId: "finns-inte" }));
    expect(s.cheapest).toBeNull();
    expect(s.saving).toBe(0);
  });

  it("hemmabutiken billigast → ingen besparing", () => {
    expect(summarizeResult(base({ cheapestStoreId: "home" })).saving).toBe(0);
  });
});

describe("groupPending", () => {
  it("grupperar per orsak med spärrade först och sorterar på namn", () => {
    const g = groupPending([
      pending("1", "Örebro", "not_reached"),
      pending("2", "Alvik", "not_reached"),
      pending("3", "Kista", "blocked"),
      pending("4", "Täby", "error"),
    ]);
    expect(g.map((x) => x.reason)).toEqual(["blocked", "error", "not_reached"]);
    expect(g[2].stores.map((s) => s.storeName)).toEqual(["Alvik", "Örebro"]);
  });

  it("tom lista → inga grupper", () => {
    expect(groupPending([])).toEqual([]);
  });
});
