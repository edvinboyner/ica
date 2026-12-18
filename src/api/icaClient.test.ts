import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  IcaHttpError,
  fetchActiveCart,
  fetchStoresForZip,
} from "./icaClient";
import { BudgetPausedError, type CallBudget } from "./callBudget";
import { createCallRecorder } from "./callLog";

/** Minimal Response-liknande mock. */
function res(status: number, body: unknown = {}, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    json: vi.fn(async () => body),
  };
}

function mockBudget(over: Partial<CallBudget> = {}): CallBudget {
  return {
    acquire: vi.fn(async () => undefined),
    acquireMany: vi.fn(async (_k, max) => max),
    settle: vi.fn(async () => undefined),
    report: vi.fn(async () => undefined),
    snapshot: vi.fn(),
    ...over,
  } as unknown as CallBudget;
}

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("apiFetch via fetchStoresForZip: statuskoder", () => {
  it("200 ger butiker (bara hemleverans) och loggas som ok", async () => {
    fetchMock.mockResolvedValue(
      res(200, {
        forHomeDelivery: [
          { accountId: "1", deliveryMethods: ["HOME_DELIVERY"] },
          { accountId: "2", deliveryMethods: ["PICKUP"] },
        ],
      })
    );
    const recorder = createCallRecorder();
    const stores = await fetchStoresForZip("12345", { recorder });
    expect(stores.map((s) => s.accountId)).toEqual(["1"]);
    expect(recorder.records()).toMatchObject([{ kind: "stores", status: 200, outcome: "ok" }]);
  });

  it.each([429, 403, 405, 202])("%i ger BLOCKED_HTTP_%i (inte NOT_LOGGED_IN) och loggas som spärrad", async (status) => {
    fetchMock.mockResolvedValue(res(status));
    const recorder = createCallRecorder();
    const err = await fetchStoresForZip("12345", { recorder }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IcaHttpError);
    expect((err as Error).message).toBe(`BLOCKED_HTTP_${status}`);
    expect(recorder.records()[0].outcome).toBe("blocked");
  });

  it("202 försöker inte läsa kroppen som JSON", async () => {
    const r = res(202);
    fetchMock.mockResolvedValue(r);
    await fetchStoresForZip("12345").catch(() => undefined);
    expect(r.json).not.toHaveBeenCalled();
  });

  it("401 ger NOT_LOGGED_IN", async () => {
    fetchMock.mockResolvedValue(res(401));
    await expect(fetchStoresForZip("12345")).rejects.toThrow("NOT_LOGGED_IN");
  });

  it("500 ger ett vanligt HTTP-fel som inte är en spärr", async () => {
    fetchMock.mockResolvedValue(res(500));
    const recorder = createCallRecorder();
    await expect(fetchStoresForZip("12345", { recorder })).rejects.toThrow("HTTP 500");
    expect(recorder.records()[0].outcome).toBe("error");
  });

  it("nätverksfel loggas som status 0 och kastas vidare", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const recorder = createCallRecorder();
    const budget = mockBudget();
    await expect(fetchStoresForZip("12345", { recorder, budget })).rejects.toThrow("Failed to fetch");
    expect(recorder.records()[0]).toMatchObject({ status: 0, outcome: "error" });
    expect(budget.report).toHaveBeenCalledWith(0);
  });

  it("loggar Retry-After och WAF-huvudet", async () => {
    fetchMock.mockResolvedValue(res(429, {}, { "retry-after": "120", "x-amzn-waf-action": "captcha" }));
    const recorder = createCallRecorder();
    await fetchStoresForZip("12345", { recorder }).catch(() => undefined);
    expect(recorder.records()[0]).toMatchObject({ retryAfterSec: 120, waf: "captcha" });
  });
});

describe("budgeten", () => {
  it("ber om en plats före varje anrop och rapporterar svaret", async () => {
    fetchMock.mockResolvedValue(res(200, { forHomeDelivery: [] }));
    const budget = mockBudget();
    await fetchStoresForZip("12345", { budget });
    expect(budget.acquire).toHaveBeenCalledWith("stores");
    expect(budget.report).toHaveBeenCalledWith(200, undefined);
  });

  it("rapporterar spärr med Retry-After till budgeten", async () => {
    fetchMock.mockResolvedValue(res(429, {}, { "retry-after": "90" }));
    const budget = mockBudget();
    await fetchStoresForZip("12345", { budget }).catch(() => undefined);
    expect(budget.report).toHaveBeenCalledWith(429, 90);
  });

  it("skickar INGET anrop när budgeten är pausad", async () => {
    const budget = mockBudget({
      acquire: vi.fn(async () => {
        throw new BudgetPausedError(Date.now() + 1000, "blocked", 429);
      }),
    });
    await expect(fetchStoresForZip("12345", { budget })).rejects.toBeInstanceOf(BudgetPausedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("fetchActiveCart", () => {
  const cart = { items: [{ productId: "p-A", quantity: 2 }] };

  it("gör bara ETT anrop (korgkontrollen i popupen och jämförelsen)", async () => {
    fetchMock.mockResolvedValue(res(200, cart));
    const items = await fetchActiveCart("s1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(items).toMatchObject([{ productId: "p-A", quantity: 2 }]);
  });

  it("spärr på själva korgen kastas (korgen är ju nödvändig)", async () => {
    fetchMock.mockResolvedValue(res(429));
    await expect(fetchActiveCart("s1")).rejects.toThrow("BLOCKED_HTTP_429");
  });
});
