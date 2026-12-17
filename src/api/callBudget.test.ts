import { describe, it, expect } from "vitest";
import {
  BudgetPausedError,
  DEFAULT_BUDGET_CONFIG,
  applyResult,
  applySettle,
  applyStart,
  cooldownMs,
  createCallBudget,
  effectiveLimit,
  initialBudgetState,
  planAcquire,
  type BudgetConfig,
  type BudgetState,
} from "./callBudget";

const T0 = 1_000_000;

/** Testkonfiguration: litet fönster så att testerna blir lättlästa. */
const cfg = (over: Partial<BudgetConfig> = {}): BudgetConfig => ({
  ...DEFAULT_BUDGET_CONFIG,
  limit: 5,
  windowMs: 10_000,
  minGapMs: 0,
  cooldownBaseMs: 60_000,
  cooldownMaxMs: 240_000,
  maxWaitMs: 60_000,
  probeTimeoutMs: 5_000,
  ...over,
});

/** Budget med falsk klocka. `sleep` flyttar klockan framåt i stället för att vänta på riktigt. */
function makeBudget(over: Partial<BudgetConfig> = {}, shared?: { state?: BudgetState }) {
  const config = cfg(over);
  let t = T0;
  const store = shared ?? {};
  const budget = createCallBudget({
    config,
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    load: async () => store.state,
    save: async (s) => {
      store.state = s;
    },
  });
  return {
    budget,
    config,
    store,
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe("planAcquire (rena funktioner)", () => {
  it("släpper igenom när budgeten är tom", () => {
    expect(planAcquire(initialBudgetState(), T0, cfg())).toEqual({
      action: "go",
      slots: 1,
      probe: false,
    });
  });

  it("väntar tills minsta avstånd gått", () => {
    const c = cfg({ minGapMs: 1000 });
    const s = applyStart(initialBudgetState(), T0, c, 1, false);
    expect(planAcquire(s, T0 + 300, c)).toEqual({ action: "wait", ms: 700 });
    expect(planAcquire(s, T0 + 1000, c).action).toBe("go");
  });

  it("väntar exakt tills det äldsta anropet lämnar fönstret när budgeten är full", () => {
    const c = cfg({ limit: 3, windowMs: 10_000 });
    let s = initialBudgetState();
    for (const dt of [0, 1000, 2000]) s = applyStart(s, T0 + dt, c, 1, false);
    // Fönstret är fullt; det äldsta (T0) lämnar fönstret efter 10 000 ms
    expect(planAcquire(s, T0 + 3000, c)).toEqual({ action: "wait", ms: 7001 });
  });

  it("ger upp (paused too_long) om väntan skulle överskrida maxWaitMs", () => {
    const c = cfg({ limit: 1, windowMs: 120_000, maxWaitMs: 30_000 });
    const s = applyStart(initialBudgetState(), T0, c, 1, false);
    const plan = planAcquire(s, T0 + 1000, c);
    expect(plan.action).toBe("paused");
    if (plan.action === "paused") expect(plan.reason).toBe("too_long");
  });

  it("begränsar antalet platser till det som är ledigt", () => {
    const c = cfg({ limit: 5 });
    const s = applyStart(initialBudgetState(), T0, c, 3, false);
    expect(planAcquire(s, T0 + 1, c, 10)).toEqual({ action: "go", slots: 2, probe: false });
  });
});

describe("applyResult – spärrbrytaren", () => {
  const c = cfg();

  it.each([429, 403, 405, 202])("status %i öppnar kretsen", (status) => {
    const s = applyResult(initialBudgetState(), T0, c, status);
    expect(s.circuit).toBe("open");
    expect(s.blockedUntil).toBe(T0 + c.cooldownBaseMs);
    expect(s.lastBlockStatus).toBe(status);
  });

  it.each([200, 404, 500, 0])("status %i öppnar inte kretsen", (status) => {
    expect(applyResult(initialBudgetState(), T0, c, status).circuit).toBe("closed");
  });

  it("följer Retry-After om den finns", () => {
    const s = applyResult(initialBudgetState(), T0, c, 429, 90);
    expect(s.blockedUntil).toBe(T0 + 90_000);
  });

  it("begränsar Retry-After till taket", () => {
    const s = applyResult(initialBudgetState(), T0, c, 429, 99_999);
    expect(s.blockedUntil).toBe(T0 + c.cooldownMaxMs);
  });

  it("fler spärrsvar från samma burst dubblar inte väntan", () => {
    let s = applyResult(initialBudgetState(), T0, c, 429);
    s = applyResult(s, T0 + 50, c, 429);
    s = applyResult(s, T0 + 100, c, 403);
    expect(s.consecutiveBlocks).toBe(1);
    expect(s.blockedUntil).toBe(T0 + c.cooldownBaseMs);
  });

  it("ett sent lyckat svar medan kretsen är öppen stänger den inte", () => {
    let s = applyResult(initialBudgetState(), T0, c, 429);
    s = applyResult(s, T0 + 10, c, 200);
    expect(s.circuit).toBe("open");
  });

  it("exponentiell väntan: 1x, 2x, 4x och sedan taket", () => {
    expect([1, 2, 3, 4, 5].map((n) => cooldownMs(n, c))).toEqual([
      60_000, 120_000, 240_000, 240_000, 240_000,
    ]);
  });
});

describe("passiv inlärning av budgeten", () => {
  const c = cfg({ limit: 60, minLimit: 10, windowMs: 300_000 });

  it("sänker budgeten till 80 % av anropen i fönstret när spärren kom", () => {
    let s = initialBudgetState();
    s = applyStart(s, T0, c, 50, false);
    s = applyResult(s, T0 + 1, c, 429);
    expect(s.observedBlockAt).toEqual([50]);
    expect(effectiveLimit(s, c)).toBe(40);
  });

  it("går aldrig under minLimit och aldrig över limit", () => {
    expect(effectiveLimit({ ...initialBudgetState(), observedBlockAt: [5] }, c)).toBe(10);
    expect(effectiveLimit({ ...initialBudgetState(), observedBlockAt: [500] }, c)).toBe(60);
  });

  it("lär sig inte av upprepade provanrop (bara av en ny spärr i frisk krets)", () => {
    let s = applyStart(initialBudgetState(), T0, c, 50, false);
    s = applyResult(s, T0 + 1, c, 429); // observerad: 50
    s = applyResult({ ...s, circuit: "half_open" }, T0 + 400_000, c, 429); // provanrop spärrat
    expect(s.observedBlockAt).toEqual([50]);
  });
});

describe("applySettle", () => {
  it("lämnar tillbaka oanvända platser", () => {
    const c = cfg();
    const s = applySettle(applyStart(initialBudgetState(), T0, c, 5, false), 5, 2);
    expect(s.callTimes).toHaveLength(2);
  });

  it("lämnar inte tillbaka fler än det finns", () => {
    expect(applySettle(initialBudgetState(), 5, 0).callTimes).toHaveLength(0);
  });
});

describe("createCallBudget", () => {
  it("överskrider aldrig gränsen i något glidande fönster", async () => {
    const { budget, now, config } = makeBudget({ limit: 5, windowMs: 10_000, minGapMs: 0 });
    const starts: number[] = [];
    for (let i = 0; i < 23; i++) {
      await budget.acquire("search");
      starts.push(now());
    }
    for (let i = 0; i < starts.length; i++) {
      const inWindow = starts.filter((t) => t > starts[i] - config.windowMs && t <= starts[i]);
      expect(inWindow.length).toBeLessThanOrEqual(config.limit);
    }
    // Och det fick faktiskt vänta (23 anrop kan inte rymmas i ett fönster på 5)
    expect(starts[22] - starts[0]).toBeGreaterThanOrEqual(config.windowMs * 3);
  });

  it("håller minsta avstånd även för samtidiga anrop", async () => {
    const { budget, now } = makeBudget({ limit: 100, minGapMs: 1000 });
    const starts: number[] = [];
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        await budget.acquire("catalogue");
        starts.push(now());
      })
    );
    starts.sort((a, b) => a - b);
    for (let i = 1; i < starts.length; i++) {
      expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(1000);
    }
  });

  it("acquireMany ger högst så många platser som är lediga", async () => {
    const { budget } = makeBudget({ limit: 5 });
    expect(await budget.acquireMany("search", 20)).toBe(5);
  });

  it("settle ger tillbaka platser till budgeten", async () => {
    const { budget } = makeBudget({ limit: 5 });
    const n = await budget.acquireMany("search", 5);
    await budget.settle(n, 1);
    expect((await budget.snapshot()).callTimes).toHaveLength(1);
  });

  it("efter en spärr kastar acquire BudgetPausedError tills nedkylningen är slut", async () => {
    const { budget, advance, config, now } = makeBudget();
    await budget.acquire("cart");
    await budget.report(429);

    const err = await budget.acquire("cart").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BudgetPausedError);
    const paused = err as BudgetPausedError;
    expect(paused.reason).toBe("blocked");
    expect(paused.until).toBe(now() + config.cooldownBaseMs);
    expect(paused.status).toBe(429);
    expect(paused.message).toBe(`BUDGET_PAUSED:${paused.until}:blocked:429`);

    advance(config.cooldownBaseMs - 1);
    await expect(budget.acquire("cart")).rejects.toBeInstanceOf(BudgetPausedError);
    advance(2);
    await expect(budget.acquire("cart")).resolves.toBeUndefined(); // provanrop
  });

  it("tillåter exakt ett provanrop efter nedkylningen", async () => {
    const { budget, advance, config } = makeBudget();
    await budget.acquire("cart");
    await budget.report(429);
    advance(config.cooldownBaseMs + 1);

    await budget.acquire("cart"); // provanropet
    const second = await budget.acquire("search").catch((e: unknown) => e);
    expect(second).toBeInstanceOf(BudgetPausedError);
    expect((second as BudgetPausedError).reason).toBe("probe_pending");
  });

  it("ett lyckat provanrop stänger kretsen och nollställer räknaren", async () => {
    const { budget, advance, config } = makeBudget();
    await budget.acquire("cart");
    await budget.report(429);
    advance(config.cooldownBaseMs + 1);
    await budget.acquire("cart");
    await budget.report(200);

    const s = await budget.snapshot();
    expect(s.circuit).toBe("closed");
    expect(s.consecutiveBlocks).toBe(0);
    await expect(budget.acquire("search")).resolves.toBeUndefined();
  });

  it("ett spärrat provanrop öppnar kretsen igen med dubbel väntan", async () => {
    const { budget, advance, config, now } = makeBudget();
    await budget.acquire("cart");
    await budget.report(429); // 1x
    advance(config.cooldownBaseMs + 1);
    await budget.acquire("cart"); // prov
    await budget.report(429); // 2x
    const s = await budget.snapshot();
    expect(s.circuit).toBe("open");
    expect(s.consecutiveBlocks).toBe(2);
    expect(s.blockedUntil).toBe(now() + config.cooldownBaseMs * 2);
  });

  it("ett provanrop som aldrig rapporterar räknas som borta efter probeTimeoutMs", async () => {
    const { budget, advance, config } = makeBudget();
    await budget.acquire("cart");
    await budget.report(429);
    advance(config.cooldownBaseMs + 1);
    await budget.acquire("cart"); // prov som aldrig får svar
    advance(config.probeTimeoutMs + 1);
    await expect(budget.acquire("cart")).resolves.toBeUndefined(); // nytt prov tillåts
  });

  it("ett provanrop som misslyckas av annan orsak (5xx) tillåter ett nytt prov", async () => {
    const { budget, advance, config } = makeBudget();
    await budget.acquire("cart");
    await budget.report(429);
    advance(config.cooldownBaseMs + 1);
    await budget.acquire("cart");
    await budget.report(500);
    expect((await budget.snapshot()).circuit).toBe("half_open");
    await expect(budget.acquire("cart")).resolves.toBeUndefined();
  });

  it("en spärr rapporterad medan en annan operation väntar stoppar den operationen", async () => {
    // Väntan sker utanför låset, så spärrrapporten kommer fram och nästa försök nekas.
    const { budget, store } = makeBudget({ limit: 1, windowMs: 10_000 });
    await budget.acquire("search"); // fyller fönstret
    let reported = false;
    const budgetWithReport = createCallBudget({
      config: cfg({ limit: 1, windowMs: 10_000 }),
      now: () => T0,
      sleep: async () => {
        if (!reported) {
          reported = true;
          await budget.report(429); // spärren kommer medan vi väntar
        }
      },
      load: async () => store.state,
      save: async (s) => {
        store.state = s;
      },
    });
    await expect(budgetWithReport.acquire("search")).rejects.toBeInstanceOf(BudgetPausedError);
  });

  it("pausen överlever en ny budget-instans (t.ex. omstartad service worker)", async () => {
    const shared: { state?: BudgetState } = {};
    const a = makeBudget({}, shared);
    await a.budget.acquire("cart");
    await a.budget.report(403);

    const b = makeBudget({}, shared); // ny instans, samma lagring
    await expect(b.budget.acquire("cart")).rejects.toBeInstanceOf(BudgetPausedError);
  });

  it("kastar too_long i stället för att hänga när väntan blir för lång", async () => {
    const { budget } = makeBudget({ limit: 1, windowMs: 600_000, maxWaitMs: 30_000 });
    await budget.acquire("search");
    const err = await budget.acquire("search").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BudgetPausedError);
    expect((err as BudgetPausedError).reason).toBe("too_long");
  });
});
