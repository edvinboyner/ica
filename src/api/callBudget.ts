/**
 * Gemensam anropsbudget med spärrbrytare (circuit breaker).
 *
 * Mål: göra FÄRRE anrop mot ICA och sluta helt när ICA säger ifrån – aldrig
 * kringgå en spärr. Modulen innehåller:
 *   1. rena funktioner (planAcquire / applyStart / applyResult / applySettle) som
 *      tar tillstånd + klocka och returnerar nytt tillstånd → lätta att testa,
 *   2. en tunn tillståndsful omslutning (createCallBudget) som persisterar
 *      tillståndet (chrome.storage.local i produktion) så att en paus överlever
 *      att service workern stoppas eller att popupen stängs.
 *
 * Tillstånd:
 *   closed    – normalt; glidande fönster (limit anrop / windowMs) + minsta avstånd
 *   open      – spärr upptäckt (429/403/405/202): INGA anrop alls tills blockedUntil
 *   half_open – nedkylningen är slut: exakt ETT provanrop tillåts. Lyckas det
 *               stängs kretsen; blir det spärr igen öppnas den med dubbel väntan.
 */
import { isBlockedStatus, classifyStatus, type CallKind } from "./callLog";

export type CircuitState = "closed" | "open" | "half_open";

export interface BudgetConfig {
  /** Max antal anrop per fönster (standard 60 – under den misstänkta, obekräftade gränsen ~80) */
  limit: number;
  /** Fönstrets längd i ms (5 min) */
  windowMs: number;
  /** Minsta avstånd mellan två anropsstarter, så att vi inte skickar bursts */
  minGapMs: number;
  /** Första väntan efter en spärr om ICA inte anger Retry-After */
  cooldownBaseMs: number;
  /** Tak för exponentiell väntan */
  cooldownMaxMs: number;
  /** Längsta väntan på en ledig plats innan vi ger upp i stället för att hänga */
  maxWaitMs: number;
  /** Efter en observerad spärr sänks budgeten till denna andel av anropen i fönstret */
  adaptiveFactor: number;
  /** Budgeten sänks aldrig under detta */
  minLimit: number;
  /** Ett provanrop som aldrig rapporterar tillbaka räknas som borta efter så här lång tid */
  probeTimeoutMs: number;
}

/**
 * Uppmätt 2026-12-17 (användarens egen körning, captcha = HTTP 405 + x-amzn-waf-action: captcha):
 *   • körning 1: 3 s mellan anrop (20/min)  → captcha efter 46 lyckade anrop
 *   • körning 2: 5 s mellan anrop (12/min)  → captcha efter 49 lyckade anrop (49 på 5 min)
 * Gränsen verkar alltså vara ett ANTAL anrop per ca 5 min (omkring 46–50), inte ett visst
 * tempo, och användarens egen surfning kan räknas in. Standarden är därför 40 per 5 min med
 * 5 s mellan anropen (ca 15–20 % marginal). Efter en spärr sänks budgeten dessutom till 80 %
 * av antalet anrop i fönstret (passiv inlärning, sparas i chrome.storage.local).
 */
export const DEFAULT_BUDGET_CONFIG: BudgetConfig = {
  limit: 40,
  windowMs: 5 * 60 * 1000,
  minGapMs: 5000,
  cooldownBaseMs: 5 * 60 * 1000,
  cooldownMaxMs: 30 * 60 * 1000,
  maxWaitMs: 15 * 60 * 1000,
  adaptiveFactor: 0.8,
  minLimit: 10,
  probeTimeoutMs: 60 * 1000,
};

export interface BudgetState {
  /** Starttider (ms) för anrop i det senaste fönstret, äldst först */
  callTimes: number[];
  circuit: CircuitState;
  /** Tidpunkt då en öppen krets får prövas igen */
  blockedUntil: number | null;
  /** Antal spärrar i rad utan lyckat provanrop emellan – styr exponentiell väntan */
  consecutiveBlocks: number;
  /** Antal anrop i fönstret när en ny spärr kom (de 5 senaste) – passiv inlärning */
  observedBlockAt: number[];
  /** När ett provanrop startade (null = inget pågår) */
  probeStartedAt: number | null;
  /** Senaste spärrens statuskod, för meddelanden */
  lastBlockStatus: number | null;
}

export function initialBudgetState(): BudgetState {
  return {
    callTimes: [],
    circuit: "closed",
    blockedUntil: null,
    consecutiveBlocks: 0,
    observedBlockAt: [],
    probeStartedAt: null,
    lastBlockStatus: null,
  };
}

/** Budgeten efter passiv inlärning: 80 % av lägsta observerade spärrpunkt, aldrig över `limit`. */
export function effectiveLimit(state: BudgetState, config: BudgetConfig): number {
  if (state.observedBlockAt.length === 0) return config.limit;
  const learned = Math.floor(Math.min(...state.observedBlockAt) * config.adaptiveFactor);
  return Math.max(config.minLimit, Math.min(config.limit, learned));
}

/** Tar bort anrop som ligger utanför fönstret. */
export function pruneWindow(state: BudgetState, now: number, config: BudgetConfig): BudgetState {
  const cutoff = now - config.windowMs;
  if (state.callTimes.length === 0 || state.callTimes[0] > cutoff) return state;
  return { ...state, callTimes: state.callTimes.filter((t) => t > cutoff) };
}

/** Varför en förfrågan nekas. */
export type PauseReason = "blocked" | "probe_pending" | "too_long";

export type AcquirePlan =
  | { action: "go"; slots: number; probe: boolean }
  | { action: "wait"; ms: number }
  | { action: "paused"; until: number | null; reason: PauseReason };

/**
 * Bestämmer vad som händer med en begäran om `want` anropsplatser just nu.
 * Ren funktion – ändrar inget tillstånd.
 */
export function planAcquire(
  rawState: BudgetState,
  now: number,
  config: BudgetConfig,
  want = 1
): AcquirePlan {
  const state = pruneWindow(rawState, now, config);

  // Öppen krets: ingenting får skickas innan nedkylningen är slut.
  if (state.circuit === "open" && state.blockedUntil !== null && now < state.blockedUntil) {
    return { action: "paused", until: state.blockedUntil, reason: "blocked" };
  }

  // Nedkylningen är slut (eller redan half_open): endast ETT provanrop åt gången.
  if (state.circuit === "open" || state.circuit === "half_open") {
    const probeActive =
      state.probeStartedAt !== null && now - state.probeStartedAt < config.probeTimeoutMs;
    if (probeActive) {
      return {
        action: "paused",
        until: (state.probeStartedAt ?? now) + config.probeTimeoutMs,
        reason: "probe_pending",
      };
    }
    return { action: "go", slots: 1, probe: true };
  }

  // Sluten krets: minsta avstånd + glidande fönster.
  const lastStart = state.callTimes.length ? state.callTimes[state.callTimes.length - 1] : null;
  if (lastStart !== null && now - lastStart < config.minGapMs) {
    return { action: "wait", ms: lastStart + config.minGapMs - now };
  }

  const limit = effectiveLimit(state, config);
  const used = state.callTimes.length;
  if (used >= limit) {
    // Vänta tills tillräckligt många gamla anrop har lämnat fönstret.
    const ms = state.callTimes[used - limit] + config.windowMs - now + 1;
    if (ms > config.maxWaitMs) {
      return { action: "paused", until: now + ms, reason: "too_long" };
    }
    return { action: "wait", ms };
  }
  return { action: "go", slots: Math.max(1, Math.min(want, limit - used)), probe: false };
}

/** Registrerar att `count` anrop startar nu (reserverar platser). */
export function applyStart(
  rawState: BudgetState,
  now: number,
  config: BudgetConfig,
  count: number,
  probe: boolean
): BudgetState {
  const state = pruneWindow(rawState, now, config);
  return {
    ...state,
    callTimes: [...state.callTimes, ...Array.from({ length: count }, () => now)],
    circuit: probe ? "half_open" : state.circuit,
    probeStartedAt: probe ? now : state.probeStartedAt,
  };
}

/** Lämnar tillbaka platser som reserverades men inte användes (t.ex. batch avbröts). */
export function applySettle(state: BudgetState, reserved: number, actuallyMade: number): BudgetState {
  const refund = Math.max(0, Math.min(reserved - actuallyMade, state.callTimes.length));
  if (refund === 0) return state;
  return { ...state, callTimes: state.callTimes.slice(0, state.callTimes.length - refund) };
}

/** Väntetid efter spärr nummer `consecutive` (1-baserat). Retry-After vinner om den finns. */
export function cooldownMs(
  consecutive: number,
  config: BudgetConfig,
  retryAfterSec?: number
): number {
  if (retryAfterSec !== undefined && retryAfterSec > 0) {
    return Math.min(Math.max(retryAfterSec * 1000, 1000), config.cooldownMaxMs);
  }
  const exp = config.cooldownBaseMs * 2 ** Math.max(0, consecutive - 1);
  return Math.min(exp, config.cooldownMaxMs);
}

/**
 * Tar emot ett svar. 429/403/405/202 öppnar kretsen; ett lyckat provanrop stänger den.
 * Fler spärrsvar från samma burst medan kretsen redan är öppen dubblar INTE väntan,
 * och lyckade svar som anländer sent (anrop som var på väg) stänger den inte.
 */
export function applyResult(
  state: BudgetState,
  now: number,
  config: BudgetConfig,
  status: number,
  retryAfterSec?: number
): BudgetState {
  if (isBlockedStatus(status)) {
    const sameBurst =
      state.circuit === "open" && state.blockedUntil !== null && now < state.blockedUntil;
    if (sameBurst) return state;

    const consecutive = state.consecutiveBlocks + 1;
    // Lär bara av spärrar som kommer när vi var "friska" – inte av upprepade provanrop.
    const freshEpisode = state.circuit === "closed";
    return {
      ...state,
      circuit: "open",
      blockedUntil: now + cooldownMs(consecutive, config, retryAfterSec),
      consecutiveBlocks: consecutive,
      probeStartedAt: null,
      lastBlockStatus: status,
      observedBlockAt: freshEpisode
        ? [...state.observedBlockAt, pruneWindow(state, now, config).callTimes.length].slice(-5)
        : state.observedBlockAt,
    };
  }

  if (state.circuit === "half_open") {
    if (classifyStatus(status) === "ok") {
      return {
        ...state,
        circuit: "closed",
        blockedUntil: null,
        consecutiveBlocks: 0,
        probeStartedAt: null,
      };
    }
    // Provanropet misslyckades av annan orsak (nätverk, 5xx): prova igen senare.
    return { ...state, probeStartedAt: null };
  }
  return state;
}

// ─── Tillståndsful omslutning ────────────────────────────────────────────────

/** Kastas när budgeten säger nej: antingen spärr-paus eller för lång väntan. */
export class BudgetPausedError extends Error {
  constructor(
    public readonly until: number | null,
    public readonly reason: PauseReason,
    public readonly status: number | null = null
  ) {
    // Format som popupens humanizeError tolkar: BUDGET_PAUSED:<epoch ms>:<orsak>:<status>
    super(`BUDGET_PAUSED:${until ?? 0}:${reason}:${status ?? 0}`);
    this.name = "BudgetPausedError";
  }
}

export interface BudgetDeps {
  config?: BudgetConfig;
  now?: () => number;
  /** I produktion: sömn som håller service workern vaken. */
  sleep?: (ms: number) => Promise<void>;
  load: () => Promise<BudgetState | undefined>;
  save: (state: BudgetState) => Promise<void>;
}

export interface CallBudget {
  /** Väntar på en ledig plats och reserverar den. Kastar BudgetPausedError vid spärr/paus. */
  acquire(kind: CallKind): Promise<void>;
  /** Reserverar upp till `max` platser åt gången (för batchar) och returnerar hur många. */
  acquireMany(kind: CallKind, max: number): Promise<number>;
  /** Lämnar tillbaka platser som reserverades men inte användes. */
  settle(reserved: number, actuallyMade: number): Promise<void>;
  /** Rapporterar ett svar (statuskod, ev. Retry-After i sekunder). */
  report(status: number, retryAfterSec?: number): Promise<void>;
  /** Aktuellt tillstånd (efter beskärning av fönstret). */
  snapshot(): Promise<BudgetState>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createCallBudget(deps: BudgetDeps): CallBudget {
  const config = deps.config ?? DEFAULT_BUDGET_CONFIG;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;

  // Korta kritiska sektioner serialiseras så att samtidiga anrop inte skriver över varandra.
  // Väntan sker UTANFÖR låset – annars kunde en spärrrapport fastna bakom en lång väntan.
  let lock: Promise<unknown> = Promise.resolve();
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = lock.then(fn, fn);
    lock = run.catch(() => undefined);
    return run;
  }

  const read = async (): Promise<BudgetState> => (await deps.load()) ?? initialBudgetState();

  async function acquireMany(_kind: CallKind, max: number): Promise<number> {
    for (;;) {
      const outcome = await exclusive<{ slots: number } | { wait: number }>(async () => {
        const state = await read();
        const t = now();
        const plan = planAcquire(state, t, config, max);
        if (plan.action === "paused") {
          throw new BudgetPausedError(plan.until, plan.reason, state.lastBlockStatus);
        }
        if (plan.action === "wait") return { wait: plan.ms };
        await deps.save(applyStart(state, t, config, plan.slots, plan.probe));
        return { slots: plan.slots };
      });
      if ("slots" in outcome) return outcome.slots;
      await sleep(outcome.wait);
    }
  }

  return {
    acquire: async (kind) => {
      await acquireMany(kind, 1);
    },
    acquireMany,
    settle: (reserved, actuallyMade) =>
      exclusive(async () => {
        const state = await read();
        await deps.save(applySettle(state, reserved, actuallyMade));
      }),
    report: (status, retryAfterSec) =>
      exclusive(async () => {
        const state = await read();
        await deps.save(applyResult(state, now(), config, status, retryAfterSec));
      }),
    snapshot: async () => pruneWindow(await read(), now(), config),
  };
}
