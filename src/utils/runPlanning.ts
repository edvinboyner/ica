/**
 * Rena hjälpfunktioner som minskar antalet anrop i en jämförelse.
 * Inga chrome.*- eller fetch-anrop här, så allt går att enhetstesta.
 */
import type { Store } from "../api/types";

// ─── Butiksurval (tillfällig begränsning tills riktigt butiksval finns) ──────

/**
 * Högsta antal butiker (inkl. hemmabutiken) som jämförs i en körning. Högt satt:
 * priscachen gör att bara det som saknas hämtas, och budgeten sprider ut anropen.
 */
export const MAX_STORES_PER_RUN = 200;

/**
 * Rangordning efter butikstyp. OBS: en HEURISTIK, ej verifierad mot verkliga
 * priser – den ger bara en stabil och förutsägbar ordning tills användaren kan
 * välja butiker själv.
 */
const FORMAT_RANK: Record<string, number> = { maxi: 0, kvantum: 1, supermarket: 2, nara: 3 };

function formatRank(store: Store): number {
  return FORMAT_RANK[store.storeFormat?.toLowerCase()] ?? 4;
}

export interface StoreSelection {
  /** Butikerna som jämförs, hemmabutiken först om den finns i listan */
  selected: Store[];
  /** Antal butiker som fanns men inte jämförs i den här körningen */
  skipped: number;
}

/**
 * Väljer högst `max` butiker. Hemmabutiken (om den ingår i listan) tas alltid med
 * och hamnar först.
 *
 * Övriga ordnas efter `ranking` (butik-id, billigast först, från förra jämförelsen) så att
 * de mest lovande butikerna hämtas först och delresultatet blir användbart tidigt. Butiker
 * utan plats i rankingen kommer efteråt, sorterade efter butikstyp och namn – alltså
 * deterministiskt mellan körningar.
 */
export function selectStores(
  stores: readonly Store[],
  homeStoreId: string | null,
  max: number = MAX_STORES_PER_RUN,
  ranking: readonly string[] = []
): StoreSelection {
  const limit = Math.max(1, max);
  const home = homeStoreId ? stores.find((s) => s.accountId === homeStoreId) : undefined;
  const rankOf = new Map(ranking.map((id, i) => [id, i]));
  const others = stores
    .filter((s) => s !== home)
    .sort((a, b) => {
      const ra = rankOf.get(a.accountId);
      const rb = rankOf.get(b.accountId);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1; // rankade butiker före orankade
      if (rb !== undefined) return 1;
      return (
        formatRank(a) - formatRank(b) ||
        a.name.localeCompare(b.name, "sv") ||
        a.accountId.localeCompare(b.accountId)
      );
    });
  const selected = [...(home ? [home] : []), ...others].slice(0, limit);
  return { selected, skipped: stores.length - selected.length };
}
