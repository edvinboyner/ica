import { describe, it, expect } from "vitest";
import {
  buildCallReport,
  classifyStatus,
  createCallRecorder,
  findFirstBlock,
  lookupStatusFor,
  parseRetryAfter,
  type CallRecord,
  type RawCall,
} from "./callLog";

/** Hjälpare: bygger en klassificerad post. */
function rec(status: number, at: number, extra: Partial<RawCall> = {}): CallRecord {
  return { kind: "search", status, at, outcome: classifyStatus(status), ...extra };
}

describe("classifyStatus", () => {
  it.each([
    [200, "ok"],
    [204, "ok"],
    [202, "blocked"], // fetch räknar 202 som ok, men det är ingen produktlista
    [403, "blocked"],
    [405, "blocked"], // AWS WAF captcha på fetch/XHR (observerat 2026-12-17)
    [429, "blocked"],
    [401, "auth"],
    [404, "not_found"],
    [500, "error"],
    [0, "error"], // inget giltigt svar
  ])("status %i → %s", (status, outcome) => {
    expect(classifyStatus(status)).toBe(outcome);
  });
});

describe("lookupStatusFor – spärrad är inte samma sak som saknas", () => {
  it("200 med träff → found", () => {
    expect(lookupStatusFor({ kind: "search", status: 200, at: 1, matched: true })).toBe("found");
  });
  it("200 utan träff → no_match (varan saknas på riktigt)", () => {
    expect(lookupStatusFor({ kind: "search", status: 200, at: 1, matched: false })).toBe("no_match");
  });
  it.each([429, 403, 405, 202])("%i → blocked, inte no_match", (status) => {
    expect(lookupStatusFor({ kind: "search", status, at: 1, matched: false })).toBe("blocked");
  });
  it.each([500, 0, 401])("%i → error", (status) => {
    expect(lookupStatusFor({ kind: "search", status, at: 1 })).toBe("error");
  });
});

describe("findFirstBlock", () => {
  it("returnerar null utan spärr", () => {
    expect(findFirstBlock([rec(200, 1), rec(200, 2)])).toBeNull();
  });

  it("räknar anrop före första spärren och i 5-minutersfönstret", () => {
    const run = [rec(200, 1000), rec(200, 2000), rec(429, 3000), rec(429, 4000)];
    // Anrop från en annan operation (t.ex. korgkontroll) strax före körningen
    const otherOperation = rec(200, 500);
    const fb = findFirstBlock(run, [otherOperation, ...run]);
    expect(fb).toEqual({
      status: 429,
      callsBefore: 2, // två anrop i körningen startade före första spärren
      callsInPrev5Min: 3, // + det från den andra operationen
    });
  });

  it("anrop äldre än 5 min före spärren räknas inte", () => {
    const old = rec(200, 1000);
    const blocked = rec(403, 1000 + 5 * 60 * 1000 + 1);
    expect(findFirstBlock([blocked], [old, blocked])?.callsInPrev5Min).toBe(0);
  });
});

describe("buildCallReport", () => {
  it("skiljer spärrade från 'saknas på riktigt'", () => {
    const records = [
      rec(200, 1, { matched: true }),
      rec(200, 2, { matched: false }), // saknas
      rec(429, 3),
      rec(0, 4),
    ];
    const report = buildCallReport(records, { now: 10 });
    expect(report.total).toBe(4);
    expect(report.noMatch).toBe(1);
    expect(report.blocked).toBe(1);
    expect(report.byStatus).toEqual({ "200": 2, "429": 1, "0": 1 });
    expect(report.firstBlock?.status).toBe(429);
  });

  it("recorder klassificerar vid inspelning", () => {
    const r = createCallRecorder();
    r.record({ kind: "cart", status: 429, at: 5 });
    expect(r.records()[0].outcome).toBe("blocked");
  });
});

describe("parseRetryAfter", () => {
  it("tolkar sekunder", () => {
    expect(parseRetryAfter("120")).toBe(120);
    expect(parseRetryAfter(" 30 ")).toBe(30);
  });
  it("tolkar ett HTTP-datum relativt nu", () => {
    const now = Date.parse("2026-12-17T12:00:00Z");
    expect(parseRetryAfter("Thu, 17 Dec 2026 12:02:00 GMT", now)).toBe(120);
  });
  it("ger 0 för ett datum som redan passerat", () => {
    const now = Date.parse("2026-12-17T12:00:00Z");
    expect(parseRetryAfter("Thu, 17 Dec 2026 11:00:00 GMT", now)).toBe(0);
  });
  it.each([null, undefined, "", "snart"])("ger undefined för %s", (v) => {
    expect(parseRetryAfter(v as string | null | undefined)).toBeUndefined();
  });
});
