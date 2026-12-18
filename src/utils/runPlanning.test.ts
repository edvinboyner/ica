import { describe, it, expect } from "vitest";
import { selectStores } from "./runPlanning";
import type { Store } from "../api/types";

const store = (id: string, name: string, storeFormat: string): Store => ({
  accountId: id,
  name,
  city: "Ort",
  storeFormat,
  deliveryMethods: ["HOME_DELIVERY"],
});

describe("selectStores", () => {
  const stores = [
    store("n1", "Nära A", "nara"),
    store("s1", "Super B", "supermarket"),
    store("k1", "Kvantum C", "kvantum"),
    store("m1", "Maxi D", "maxi"),
    store("m2", "Maxi E", "maxi"),
    store("x1", "Okänd F", "annat"),
  ];

  it("tar alltid med hemmabutiken och lägger den först", () => {
    const { selected } = selectStores(stores, "n1", 3);
    expect(selected[0].accountId).toBe("n1");
    expect(selected).toHaveLength(3);
  });

  it("rangordnar övriga efter butikstyp (maxi, kvantum, supermarket, nära, övrigt)", () => {
    const { selected } = selectStores(stores, null, 6);
    expect(selected.map((s) => s.accountId)).toEqual(["m1", "m2", "k1", "s1", "n1", "x1"]);
  });

  it("räknar hur många som hoppas över", () => {
    expect(selectStores(stores, "k1", 4).skipped).toBe(2);
    expect(selectStores(stores, "k1", 10).skipped).toBe(0);
  });

  it("är deterministiskt oavsett ordning på indata", () => {
    const a = selectStores(stores, "k1", 4).selected.map((s) => s.accountId);
    const b = selectStores([...stores].reverse(), "k1", 4).selected.map((s) => s.accountId);
    expect(a).toEqual(b);
  });

  it("hanterar att hemmabutiken inte finns i listan", () => {
    const { selected } = selectStores(stores, "saknas", 2);
    expect(selected.map((s) => s.accountId)).toEqual(["m1", "m2"]);
  });

  it("tar minst en butik även om max är 0", () => {
    expect(selectStores(stores, null, 0).selected).toHaveLength(1);
  });

  describe("rangordning från förra jämförelsen", () => {
    it("rankade butiker kommer först (billigast först), hemmabutiken ändå allra först", () => {
      const { selected } = selectStores(stores, "n1", 6, ["x1", "s1", "m2"]);
      expect(selected.map((s) => s.accountId)).toEqual(["n1", "x1", "s1", "m2", "m1", "k1"]);
    });

    it("orankade butiker följer den vanliga ordningen efter de rankade", () => {
      const { selected } = selectStores(stores, null, 6, ["s1"]);
      expect(selected.map((s) => s.accountId)).toEqual(["s1", "m1", "m2", "k1", "n1", "x1"]);
    });

    it("ignorerar id:n i rankingen som inte längre finns", () => {
      const { selected } = selectStores(stores, null, 3, ["borta", "k1"]);
      expect(selected.map((s) => s.accountId)).toEqual(["k1", "m1", "m2"]);
    });

    it("tom ranking ger samma ordning som förut", () => {
      expect(selectStores(stores, null, 6, []).selected.map((s) => s.accountId)).toEqual(
        selectStores(stores, null, 6).selected.map((s) => s.accountId)
      );
    });
  });
});
