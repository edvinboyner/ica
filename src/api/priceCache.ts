/**
 * Cache för priser, så att samma butik och vara inte hämtas om från ICA i onödan.
 *
 * Per BUTIK (priser skiljer sig mellan butiker, så nycklarna innehåller alltid butikens id):
 *
 *   • prisuppslag (decorate) – en post per butik (`decCache:<butik>`), nyckel `<productId>`,
 *                  livslängd 6 h. Sparar RÅA fält (hyllpris, aktuellt pris, kampanjtexter) och
 *                  inte det uträknade priset, så en ändrad mängd i korgen kräver inga nya
 *                  anrop – priset räknas om lokalt för det antal som gäller just nu.
 *
 * Bara TRYGGA svar sparas: ett uppslag som blev spärrat eller fel sparas aldrig – annars
 * skulle ett fel leva kvar i timmar.
 *
 * Modulen är ren (lagringen och klockan injiceras) och kan enhetstestas.
 */
import type { RawDecoratedProduct } from "../utils/decorate";

/** Livslängd för sparade prisuppslag (decorate). Kampanjer byter oftare än hyllpriser. */
export const DECORATED_TTL_MS = 6 * 60 * 60 * 1000;

const DEC_PREFIX = "decCache:";
/**
 * Nycklar från äldre versioner (sortiment och sökresultat). Skrivs inte längre, men
 * `prune()` städar bort dem ur användarens lagring så att de inte ligger kvar för alltid.
 */
const LEGACY_PREFIXES = ["catCache:", "srchCache:"];

/** Minimal lagring (chrome.storage.local uppfyller detta). */
export interface CacheStorage {
  get(keys: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

/** Sparat prisuppslag för en vara i en butik. `found: false` = butiken säljer den inte. */
export interface CachedDecorated {
  found: boolean;
  raw?: RawDecoratedProduct;
}

interface DecoratedEntry extends CachedDecorated {
  at: number;
}

type DecoratedMap = Record<string, DecoratedEntry>;

export interface PriceCacheOptions {
  storage: CacheStorage;
  now?: () => number;
  decoratedTtlMs?: number;
}

/** Hur mycket av en körning som kom från cachen (visas i rapporten). */
export interface CacheUsage {
  /** Antal prisuppslag (vara i butik) som kom från cachen */
  decoratedHits: number;
  /** Tidpunkt för den äldsta cachade uppgiften som användes, annars null */
  oldestAt: number | null;
}

export interface PriceCache {
  /** Färska prisuppslag per productId. Saknade eller utgångna poster finns inte i resultatet. */
  getDecorated(
    storeId: string,
    productIds: readonly string[],
    options?: { track?: boolean }
  ): Promise<Map<string, CachedDecorated>>;
  /**
   * Sparar uppslag. Anroparen ger bara TRYGGA svar (träff eller verkligt "saknas");
   * spärr och fel ska aldrig hit.
   */
  putDecorated(
    storeId: string,
    entries: ReadonlyArray<{ productId: string; item: CachedDecorated }>
  ): Promise<void>;
  /** Tar bort utgångna poster så att lagringen inte växer i det oändliga. */
  prune(): Promise<number>;
  usage(): CacheUsage;
  resetUsage(): void;
}

export function createPriceCache(options: PriceCacheOptions): PriceCache {
  const { storage } = options;
  const now = options.now ?? Date.now;
  const decTtl = options.decoratedTtlMs ?? DECORATED_TTL_MS;

  let usage: CacheUsage = { decoratedHits: 0, oldestAt: null };
  const noteUse = (at: number): void => {
    usage.oldestAt = usage.oldestAt === null ? at : Math.min(usage.oldestAt, at);
  };

  // Skrivningar till samma butiks post köas så att två batchar inte skriver över varandra.
  let writeChain: Promise<unknown> = Promise.resolve();
  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => undefined);
    return next;
  };

  const fresh = (at: number, ttl: number): boolean => {
    const age = now() - at;
    return age >= 0 && age < ttl; // en klocka som gått bakåt räknas som ogiltig
  };

  return {
    async getDecorated(storeId, productIds, options) {
      const track = options?.track !== false; // false = bara titta (räknas inte som cacheanvändning)
      const key = DEC_PREFIX + storeId;
      const map = ((await storage.get(key))[key] ?? {}) as DecoratedMap;
      const out = new Map<string, CachedDecorated>();
      for (const id of productIds) {
        const e = map[id];
        if (!e || !fresh(e.at, decTtl)) continue;
        if (track) {
          usage.decoratedHits += 1;
          noteUse(e.at);
        }
        out.set(id, e.found ? { found: true, ...(e.raw ? { raw: e.raw } : {}) } : { found: false });
      }
      return out;
    },

    putDecorated(storeId, entries) {
      if (entries.length === 0) return Promise.resolve();
      return serialized(async () => {
        const key = DEC_PREFIX + storeId;
        const map = ((await storage.get(key))[key] ?? {}) as DecoratedMap;
        const t = now();
        for (const e of entries) map[e.productId] = { ...e.item, at: t };
        await storage.set({ [key]: map });
      });
    },

    async prune() {
      const all = await storage.get(null);
      const dead: string[] = [];
      const rewrite: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(all)) {
        if (LEGACY_PREFIXES.some((pre) => key.startsWith(pre))) {
          dead.push(key);
        } else if (key.startsWith(DEC_PREFIX)) {
          const map = (value ?? {}) as DecoratedMap;
          const keep = Object.entries(map).filter(([, e]) => fresh(e.at, decTtl));
          if (keep.length === 0) dead.push(key);
          else if (keep.length !== Object.keys(map).length) rewrite[key] = Object.fromEntries(keep);
        }
      }
      if (dead.length) await storage.remove(dead);
      if (Object.keys(rewrite).length) await storage.set(rewrite);
      return dead.length;
    },

    usage: () => ({ ...usage }),
    resetUsage() {
      usage = { decoratedHits: 0, oldestAt: null };
    },
  };
}
