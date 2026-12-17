import { describe, expect, it } from "vitest";
import { HISTORY_MAX_AGE_MS, mergeHistory, pickPadding } from "./itemHistory";

const DAY = 24 * 60 * 60 * 1000;

describe("mergeHistory", () => {
  it("lägger till nya varor och sorterar nyast först", () => {
    const h = mergeHistory([{ id: "a", at: 1000 }], ["b", "c"], 5000);
    expect(h.map((e) => e.id)).toEqual(["b", "c", "a"]);
  });

  it("en vara som ses igen får ny tid och dubbleras inte", () => {
    const h = mergeHistory([{ id: "a", at: 1000 }, { id: "b", at: 2000 }], ["a"], 9000);
    expect(h).toEqual([
      { id: "a", at: 9000 },
      { id: "b", at: 2000 },
    ]);
  });

  it("glömmer varor som inte setts på länge", () => {
    const now = 100 * DAY;
    const h = mergeHistory([{ id: "gammal", at: now - HISTORY_MAX_AGE_MS - 1 }, { id: "ny", at: now - DAY }], [], now);
    expect(h.map((e) => e.id)).toEqual(["ny"]);
  });

  it("begränsar längden och behåller de nyaste", () => {
    const prev = Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, at: 1000 + i }));
    const h = mergeHistory(prev, [], 2000, 3);
    expect(h.map((e) => e.id)).toEqual(["p9", "p8", "p7"]);
  });

  it("ignorerar trasiga poster i lagringen", () => {
    const broken = [null, { id: 5, at: 1 }, { id: "ok", at: 10 }, { id: "nan", at: NaN }] as never;
    expect(mergeHistory(broken, [], 20).map((e) => e.id)).toEqual(["ok"]);
  });
});

describe("pickPadding", () => {
  const history = ["a", "b", "c", "d"].map((id, i) => ({ id, at: 100 - i }));
  it("tar nyaste först och hoppar över undantagna", () => {
    expect(pickPadding(history, new Set(["a", "c"]), 2)).toEqual(["b", "d"]);
  });
  it("ger tomt när det inte finns plats eller kandidater", () => {
    expect(pickPadding(history, new Set(), 0)).toEqual([]);
    expect(pickPadding(history, new Set(["a", "b", "c", "d"]), 5)).toEqual([]);
  });
});
