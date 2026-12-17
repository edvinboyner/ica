/**
 * Cache för priser, så att samma butik och vara inte hämtas om från ICA i onödan.
 *
 * Två lager, båda PER BUTIK (priser skiljer sig mellan butiker, så nycklarna
 * innehåller alltid butikens id):
 *   • sortiment  – en post per butik (`catCache:<butik>`), livslängd 12 h
 *   • sökresultat – en post per butik (`srchCache:<butik>`), nyckel `<vara>:<antal>`,
 *                  livslängd 6 h. Antalet ingår eftersom flerköpserbjudanden
 *                  ("2 för 70 kr") ger olika pris beroende på hur många som köps.
 *
 *   • prisuppslag (decorate) – en post per butik (`decCache:<butik>`), nyckel `<productId>`,
 *                  livslängd 6 h. Sparar RÅA fält (hyllpris, aktuellt pris, kampanjtexter) och
 *                  inte det uträknade priset, så en ändrad mängd i korgen kräver inga nya
 *                  anrop – priset räknas om lokalt för det antal som gäller just nu.
 *
 * Bara KOMPLETTA och TRYGGA svar sparas: ett sortiment där något anrop misslyckades,
 * eller ett sökresultat som blev spärrat/fel, sparas aldrig – annars skulle ett fel
 * leva kvar i timmar.
 *
 * Modulen är ren (lagringen och klockan injiceras) och kan enhetstestas.
 */
import type { LookupStatus } from "./callLog";
import type { Product } from "./types";
import type { StoreCatalogue } from "./icaClient";
import type { RawDecoratedProduct } from "../utils/decorate";

/** Livslängd för ett sparat sortiment. */
export const CATALOGUE_TTL_MS = 12 * 60 * 60 * 1000;
/** Livslängd för sparade sökresultat (kampanjer byter oftare än ordinarie priser). */
export const SEARCH_TTL_MS = 6 * 60 * 60 * 1000;

/** Livslängd för sparade prisuppslag (decorate). Kampanjer byter oftare än hyllpriser. */
export const DECORATED_TTL_MS = 6 * 60 * 60 * 1000;

const CAT_PREFIX = "catCache:";
const DEC_PREFIX = "decCache:";
const SRCH_PREFIX = "srchCache:";

/** Minimal lagring (chrome.storage.local uppfyller detta). */
export interface CacheStorage {
  get(keys: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

/** Sparad vara – bara fälten som prisberäkningen använder (håller storleken nere). */
interface CompactProduct {
  i: string; // productId
  r?: string; // retailerProductId
  n: string; // namn (behövs för att fylla i varunamn i korgen)
  a?: string; // hyllpris (price.amount)
  c?: string; // aktuellt pris (price.current.amount)
  m?: string; // äldre kampanjfält (promoPrice.amount)
}

interface CatalogueEntry {
  at: number;
  lihpAdded: number;
  products: CompactProduct[];
}

/** Ett sparat sökresultat för en vara i en butik. */
export interface CachedSearch {
  price: number | null;
  available: boolean;
  maxDealUnits?: number;
  lookup: LookupStatus;
}

interface SearchEntry extends CachedSearch {
  at: number;
}

type SearchMap = Record<string, SearchEntry>;

/** Sparat prisuppslag för en vara i en butik. `found: false` = butiken säljer den inte. */
export interface CachedDecorated {
  found: boolean;
  raw?: RawDecoratedProduct;
}

interface DecoratedEntry extends CachedDecorated {
  at: number;
}

type DecoratedMap = Record<string, DecoratedEntry>;

export function compactProduct(p: Product): CompactProduct {
  return {
    i: p.productId,
    ...(p.retailerProductId ? { r: p.retailerProductId } : {}),
    n: p.name,
    ...(p.price?.amount !== undefined ? { a: p.price.amount } : {}),
    ...(p.price?.current?.amount !== undefined ? { c: p.price.current.amount } : {}),
    ...(p.promoPrice?.amount !== undefined ? { m: p.promoPrice.amount } : {}),
  };
}

export function expandProduct(c: CompactProduct): Product {
  const price =
    c.a !== undefined || c.c !== undefined
      ? {
          amount: c.a ?? c.c ?? "0",
          currency: "SEK",
          ...(c.c !== undefined ? { current: { amount: c.c } } : {}),
        }
      : undefined;
  return {
    productId: c.i,
    name: c.n,
    ...(c.r ? { retailerProductId: c.r } : {}),
    ...(price ? { price } : {}),
    ...(c.m !== undefined ? { promoPrice: { amount: c.m, currency: "SEK" } } : {}),
  };
}

/** Nyckel för ett sökresultat inom en butik. */
export function searchKey(retailerProductId: string, quantity: number): string {
  return `${retailerProductId}:${quantity}`;
}

/** Är resultatet värt att spara? Spärr, fel och "ej kontrollerad" sparas aldrig. */
export function isCacheableLookup(lookup: LookupStatus): boolean {
  return lookup === "found" || lookup === "no_match";
}

export interface PriceCacheOptions {
  storage: CacheStorage;
  now?: () => number;
  catalogueTtlMs?: number;
  searchTtlMs?: number;
  decoratedTtlMs?: number;
}

/** Hur mycket av en körning som kom från cachen (visas i rapporten). */
export interface CacheUsage {
  catalogueHits: number;
  searchHits: number;
  /** Antal prisuppslag (vara i butik) som kom från cachen */
  decoratedHits: number;
  /** Tidpunkt för den äldsta cachade uppgiften som användes, annars null */
  oldestAt: number | null;
}

export interface PriceCache {
  getCatalogue(storeId: string): Promise<StoreCatalogue | null>;
  putCatalogue(storeId: string, catalogue: StoreCatalogue): Promise<void>;
  getSearches(
    storeId: string,
    wanted: ReadonlyArray<{ retailerProductId: string; quantity: number }>
  ): Promise<Map<string, CachedSearch>>;
  putSearches(
    storeId: string,
    entries: ReadonlyArray<{ retailerProductId: string; quantity: number; result: CachedSearch }>
  ): Promise<void>;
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
  const catTtl = options.catalogueTtlMs ?? CATALOGUE_TTL_MS;
  const srchTtl = options.searchTtlMs ?? SEARCH_TTL_MS;
  const decTtl = options.decoratedTtlMs ?? DECORATED_TTL_MS;

  let usage: CacheUsage = { catalogueHits: 0, searchHits: 0, decoratedHits: 0, oldestAt: null };
  const noteUse = (at: number): void => {
    usage.oldestAt = usage.oldestAt === null ? at : Math.min(usage.oldestAt, at);
  };

  // Skrivningar till samma butiks sökpost köas så att två batchar inte skriver över varandra.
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
    async getCatalogue(storeId) {
      const key = CAT_PREFIX + storeId;
      const entry = (await storage.get(key))[key] as CatalogueEntry | undefined;
      if (!entry || !Array.isArray(entry.products) || !fresh(entry.at, catTtl)) return null;
      usage.catalogueHits += 1;
      noteUse(entry.at);
      return { products: entry.products.map(expandProduct), failedCalls: 0, lihpAdded: entry.lihpAdded };
    },

    async putCatalogue(storeId, catalogue) {
      // Ofullständigt sortiment (ett anrop misslyckades) sparas inte.
      if (catalogue.failedCalls !== 0 || catalogue.products.length === 0) return;
      const entry: CatalogueEntry = {
        at: now(),
        lihpAdded: catalogue.lihpAdded,
        products: catalogue.products.map(compactProduct),
      };
      await storage.set({ [CAT_PREFIX + storeId]: entry });
    },

    async getSearches(storeId, wanted) {
      const key = SRCH_PREFIX + storeId;
      const map = ((await storage.get(key))[key] ?? {}) as SearchMap;
      const out = new Map<string, CachedSearch>();
      for (const w of wanted) {
        const k = searchKey(w.retailerProductId, w.quantity);
        const e = map[k];
        if (!e || !fresh(e.at, srchTtl)) continue;
        usage.searchHits += 1;
        noteUse(e.at);
        const { at: _at, ...result } = e;
        out.set(k, result);
      }
      return out;
    },

    putSearches(storeId, entries) {
      const cacheable = entries.filter((e) => isCacheableLookup(e.result.lookup));
      if (cacheable.length === 0) return Promise.resolve();
      return serialized(async () => {
        const key = SRCH_PREFIX + storeId;
        const map = ((await storage.get(key))[key] ?? {}) as SearchMap;
        const t = now();
        for (const e of cacheable) {
          map[searchKey(e.retailerProductId, e.quantity)] = { ...e.result, at: t };
        }
        await storage.set({ [key]: map });
      });
    },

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
        if (key.startsWith(CAT_PREFIX)) {
          const e = value as CatalogueEntry | undefined;
          if (!e || !fresh(e.at, catTtl)) dead.push(key);
        } else if (key.startsWith(SRCH_PREFIX)) {
          const map = (value ?? {}) as SearchMap;
          const keep = Object.entries(map).filter(([, e]) => fresh(e.at, srchTtl));
          if (keep.length === 0) dead.push(key);
          else if (keep.length !== Object.keys(map).length) rewrite[key] = Object.fromEntries(keep);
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
      usage = { catalogueHits: 0, searchHits: 0, decoratedHits: 0, oldestAt: null };
    },
  };
}
