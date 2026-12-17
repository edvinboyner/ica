import { describe, expect, it } from "vitest";
import {
  DECORATE_MAX_IDS,
  missingDecorated,
  planDecorateGroups,
  priceFromDecorated,
  toStoreProduct,
  unverifiedDecorated,
  type RawDecoratedProduct,
} from "./decorate";

/** Rå produkt som i ICA:s svar (observerade värden, se docs/rate-limit-plan.md). */
const raw = (over: Partial<RawDecoratedProduct> = {}): RawDecoratedProduct => ({
  productId: "p1",
  retailerProductId: "R1",
  name: "Tomatpuré 200g ICA",
  regular: "18.65",
  available: true,
  promotions: [],
  ...over,
});

describe("priceFromDecorated", () => {
  it("utan kampanj: hyllpriset gäller", () => {
    expect(priceFromDecorated(raw(), 1)).toMatchObject({
      regular: 18.65,
      price: 18.65,
      available: true,
      lookup: "found",
    });
  });

  it('"N för X kr" gäller först när antalet når kravet', () => {
    const r = raw({ promotions: [{ description: "3 för 45 kr", requiredQty: 3 }] });
    expect(priceFromDecorated(r, 2).price).toBe(18.65); // kravet ej uppfyllt
    expect(priceFromDecorated(r, 3).price).toBe(15); // 45 / 3
    expect(priceFromDecorated(r, 5).price).toBe(15);
  });

  it("requiredProductQuantity saknas: N ur texten används", () => {
    const r = raw({ promotions: [{ description: "2 för 22 kr" }] });
    expect(priceFromDecorated(r, 1).price).toBe(18.65);
    expect(priceFromDecorated(r, 2).price).toBe(11);
  });

  it('"X kr/st" gäller alltid, även för ett enda styck (observerat: morötter 15 kr/st)', () => {
    const r = raw({ regular: "28.98", promotions: [{ description: "15 kr/st" }] });
    expect(priceFromDecorated(r, 1).price).toBe(15);
    const komma = raw({ regular: "30.00", promotions: [{ description: "54,90 kr/st" }] });
    expect(priceFromDecorated(komma, 1).price).toBe(30); // dyrare än hyllpriset → ignoreras
  });

  it("lägsta pris vinner när flera kampanjer finns (dubbletter)", () => {
    const r = raw({
      regular: "14.00",
      promotions: [
        { description: "4 för 48 kr", requiredQty: 4 },
        { description: "4 för 48 kr" }, // dubblett utan requiredQty
        { description: "3 för 30 kr", requiredQty: 3 },
      ],
    });
    expect(priceFromDecorated(r, 4).price).toBe(10);
  });

  it("aktuellt pris (price.current) används om det är lägre än hyllpriset", () => {
    expect(priceFromDecorated(raw({ regular: "30.00", current: "25.00" }), 1)).toMatchObject({
      regular: 30,
      current: 25,
      price: 25,
    });
  });

  it('hushållsgräns "Max 1 erbj/hushåll" ger maxDealUnits bara när antalet överstiger den', () => {
    const r = raw({
      regular: "15.00",
      promotions: [{ description: "2 för 23 kr -- Max 1 erbj/hushåll", requiredQty: 2 }],
    });
    expect(priceFromDecorated(r, 2).maxDealUnits).toBeUndefined();
    expect(priceFromDecorated(r, 4)).toMatchObject({ price: 11.5, maxDealUnits: 2 });
  });

  it("ej tillgänglig vara → ej tillgänglig och 'no_match' (saknas), inte 'spärrad'", () => {
    expect(priceFromDecorated(raw({ available: false }), 1)).toMatchObject({
      available: false,
      lookup: "no_match",
    });
  });

  it("vara utan något pris → ej tillgänglig", () => {
    expect(priceFromDecorated(raw({ regular: undefined }), 1)).toMatchObject({
      price: null,
      available: false,
    });
  });

  it("ogiltiga eller tomma kampanjtexter ger inget fel", () => {
    const r = raw({
      promotions: [{ description: "" }, { description: "Köp mer, spara mer" }, { description: "0 för 0 kr" }],
    });
    expect(priceFromDecorated(r, 3).price).toBe(18.65);
  });
});

describe("hjälpresultat", () => {
  it("varan fanns inte i svaret → saknas", () => {
    expect(missingDecorated()).toMatchObject({ available: false, price: null, lookup: "no_match" });
  });
  it("spärrat/felat anrop → okänt, inte saknas", () => {
    expect(unverifiedDecorated("blocked").lookup).toBe("blocked");
    expect(unverifiedDecorated("error").lookup).toBe("error");
  });
});

describe("toStoreProduct", () => {
  it("lägger hyllpris i price.amount och aktuellt pris i price.current", () => {
    const d = priceFromDecorated(raw({ regular: "30.00", current: "25.00" }), 1);
    expect(toStoreProduct("p1", undefined, d)).toMatchObject({
      productId: "p1",
      retailerProductId: "R1",
      price: { amount: "30", current: { amount: "25" } },
    });
  });
  it("ger null för otillgängliga varor och varor utan id", () => {
    expect(toStoreProduct("p1", "R1", missingDecorated())).toBeNull();
    const noRid = priceFromDecorated(raw({ retailerProductId: undefined }), 1);
    expect(toStoreProduct("p1", undefined, noRid)).toBeNull();
    expect(toStoreProduct("p1", "R9", noRid)?.retailerProductId).toBe("R9");
  });
});

describe("planDecorateGroups", () => {
  const items = (n: number) => Array.from({ length: n }, (_, i) => ({ productId: `p${i}`, quantity: 1 }));

  it("ett anrop per butik när korgen ryms", () => {
    const g = planDecorateGroups([
      { storeId: "a", items: items(10) },
      { storeId: "b", items: items(10) },
    ]);
    expect(g.map((x) => x.storeId)).toEqual(["a", "b"]);
  });

  it(`delar upp i högst ${DECORATE_MAX_IDS} id per anrop och behåller butiksordningen`, () => {
    const g = planDecorateGroups([
      { storeId: "a", items: items(50) },
      { storeId: "b", items: items(3) },
    ]);
    expect(g.map((x) => [x.storeId, x.items.length])).toEqual([
      ["a", 24],
      ["a", 24],
      ["a", 2],
      ["b", 3],
    ]);
  });

  it("tom lista → inga anrop", () => {
    expect(planDecorateGroups([])).toEqual([]);
    expect(planDecorateGroups([{ storeId: "a", items: [] }])).toEqual([]);
  });
});
