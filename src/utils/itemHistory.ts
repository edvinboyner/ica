/**
 * Historik över varor som setts i användarens korg, för att fylla upp decorate-anrop.
 *
 * Ett decorate-anrop kostar lika mycket för 3 id som för 24. När bara några få varor
 * saknas i en butiks cache fylls anropet därför upp med varor ur historiken, så att de
 * redan är hämtade nästa gång de läggs i korgen – utan ett enda extra anrop. Cachen
 * sparar rådata per vara och butik, så fyllnadsvarorna kan prissättas för valfri mängd.
 *
 * Ren modul (ingen lagring, ingen klocka) så att allt går att enhetstesta.
 */

/** En sedd vara och när den senast låg i korgen. */
export interface HistoryEntry {
  id: string;
  at: number;
}

/** Högsta antal varor som sparas i historiken. */
export const HISTORY_MAX = 150;
/** Varor som inte setts på så här länge glöms (de är troligen inte längre aktuella). */
export const HISTORY_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;

/** Lägger till de varor som setts nu, tar bort gamla och dubbletter och sorterar nyast först. */
export function mergeHistory(
  previous: readonly HistoryEntry[],
  seenIds: readonly string[],
  now: number,
  max: number = HISTORY_MAX
): HistoryEntry[] {
  const latest = new Map<string, number>();
  for (const e of previous) {
    if (e && typeof e.id === "string" && Number.isFinite(e.at)) {
      latest.set(e.id, Math.max(latest.get(e.id) ?? 0, e.at));
    }
  }
  for (const id of seenIds) latest.set(id, now);
  return [...latest.entries()]
    .filter(([, at]) => now - at <= HISTORY_MAX_AGE_MS)
    .map(([id, at]) => ({ id, at }))
    .sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
    .slice(0, Math.max(0, max));
}

/** Väljer högst `n` varor ur historiken (nyast först) som inte finns i `exclude`. */
export function pickPadding(
  history: readonly HistoryEntry[],
  exclude: ReadonlySet<string>,
  n: number
): string[] {
  if (n <= 0) return [];
  const out: string[] = [];
  for (const e of history) {
    if (exclude.has(e.id)) continue;
    out.push(e.id);
    if (out.length >= n) break;
  }
  return out;
}
