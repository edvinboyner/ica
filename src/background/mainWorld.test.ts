import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { decorateInMainWorld } from "./mainWorld";
import type { DecorateGroup } from "../utils/decorate";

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

const FAST = { maxConcurrent: 2, minGapMs: 0 };

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("decorateInMainWorld", () => {
  const dGroup = (storeId = "s1", ids = ["p1", "p2"]): DecorateGroup => ({
    storeId,
    items: ids.map((productId) => ({ productId, quantity: 1 })),
  });
  /** Svar i samma form som ICA:s (observerad) decorate-respons. */
  const decorated = (products: unknown[] = []) => ({ products, missedPromotions: [], restrictedGroups: {} });
  const icaProduct = {
    productId: "p1",
    retailerProductId: "R1",
    name: "Tomatpuré 200g ICA",
    price: { amount: "18.65", current: { amount: "16.00" } },
    available: true,
    promotions: [
      { promoId: "x", description: "3 för 45 kr", requiredProductQuantity: 3, type: "OFFER" },
      { promoId: "y", description: "2 för 30 kr", type: "OFFER" },
    ],
  };

  beforeEach(() => {
    vi.stubGlobal("window", {
      __INITIAL_STATE__: { session: { csrf: { token: "TEST-TOKEN" }, metadata: { assetVersion: "v123" } } },
    });
  });

  it("skickar PUT med lista av productId och sidans egna huvuden", async () => {
    fetchMock.mockResolvedValue(res(200, decorated([icaProduct])));
    const out = await decorateInMainWorld([dGroup("s9")], FAST);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/stores/s9/api/webproductpagews/v6/products");
    expect(init.method).toBe("PUT");
    expect(init.credentials).toBe("include");
    expect(JSON.parse(init.body)).toEqual(["p1", "p2"]);
    expect(init.headers).toMatchObject({
      "Content-Type": "application/json",
      "X-CSRF-TOKEN": "TEST-TOKEN",
      "ecom-request-source": "web",
      "ecom-request-source-version": "v123",
    });
    expect(out.tokenMissing).toBe(false);
  });

  it("returnerar råa fält: priser, tillgänglighet och kampanjtexter", async () => {
    fetchMock.mockResolvedValue(res(200, decorated([icaProduct])));
    const { calls } = await decorateInMainWorld([dGroup()], FAST);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ groupIndex: 0, storeId: "s1", status: 200 });
    expect(calls[0].at).toBeGreaterThan(0);
    expect(calls[0].products).toEqual([
      {
        productId: "p1",
        retailerProductId: "R1",
        name: "Tomatpuré 200g ICA",
        regular: "18.65",
        current: "16.00",
        available: true,
        promotions: [
          { description: "3 för 45 kr", requiredQty: 3 },
          { description: "2 för 30 kr" }, // requiredProductQuantity saknas → fältet utelämnas
        ],
      },
    ]);
  });

  it("utan CSRF-token skickas inget anrop alls", async () => {
    vi.stubGlobal("window", { __INITIAL_STATE__: {} });
    const out = await decorateInMainWorld([dGroup()], FAST);
    expect(out).toEqual({ calls: [], tokenMissing: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("403 med ecom-csrf-failure markeras som csrfFailure och stoppar körningen", async () => {
    fetchMock.mockResolvedValue(res(403, "", { "ecom-csrf-failure": "true" }));
    const { calls } = await decorateInMainWorld([dGroup("a"), dGroup("b"), dGroup("c")], {
      maxConcurrent: 1,
      minGapMs: 0,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ status: 403, csrfFailure: true, products: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([429, 403, 405, 202])("%i (spärr) stoppar fler anrop och sparar Retry-After", async (status) => {
    fetchMock.mockResolvedValue(res(status, {}, { "retry-after": "120", "x-amzn-waf-action": "captcha" }));
    const { calls } = await decorateInMainWorld([dGroup("a"), dGroup("b"), dGroup("c")], {
      maxConcurrent: 1,
      minGapMs: 0,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ status, retryAfterRaw: "120", waf: "captcha" });
    expect(calls[0].csrfFailure).toBeUndefined();
  });

  it("500 är ett fel, inte en spärr: nästa grupp körs ändå", async () => {
    fetchMock.mockResolvedValueOnce(res(500)).mockResolvedValueOnce(res(200, decorated([icaProduct])));
    const { calls } = await decorateInMainWorld([dGroup("a"), dGroup("b")], { maxConcurrent: 1, minGapMs: 0 });
    expect(calls.map((c) => c.status)).toEqual([500, 200]);
  });

  it("nätverksfel och oläsbar body ger status 0 utan att kasta", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(res(200, "BAD"));
    const { calls } = await decorateInMainWorld([dGroup("a"), dGroup("b")], { maxConcurrent: 1, minGapMs: 0 });
    expect(calls.map((c) => c.status)).toEqual([0, 0]);
    expect(calls.every((c) => c.products.length === 0)).toBe(true);
  });

  it("ett anrop per grupp, även med flera samtidiga", async () => {
    fetchMock.mockResolvedValue(res(200, decorated()));
    const groups = ["a", "b", "c", "d", "e"].map((s) => dGroup(s));
    const { calls } = await decorateInMainWorld(groups, FAST);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(calls.map((c) => c.groupIndex).sort()).toEqual([0, 1, 2, 3, 4]);
  });
});
