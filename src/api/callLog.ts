/**
 * Anropslogg för ICA-API:erna.
 *
 * Modulen är medvetet ren (inga chrome.*-anrop, ingen fetch) så att den går att
 * enhetstesta. Den gör tre saker:
 *   1. klassificerar HTTP-statuskoder (ok / spärrad / ej inloggad / saknas / fel),
 *   2. samlar anrop under en operation (createCallRecorder),
 *   3. bygger en sammanfattning (CallReport) som popupen visar.
 *
 * Viktig distinktion: "spärrad" (429/403/202/405) är något annat än "varan saknas"
 * (HTTP 200 men sökningen gav ingen träff). Tidigare sväljdes båda tyst.
 */

/** Vilken typ av ICA-anrop det gäller. */
export type CallKind =
  | "stores" // butikslistan (handla.ica.se)
  | "cart" // aktiv varukorg
  | "catalogue" // produktlista per butik (v5 product-pages)
  | "search" // v6 sök per (butik, vara)
  | "decorate" // PUT v6/products: pris + kampanjer för många varor i en butik
  | "entity_lookup"; // fallback-sökning för varor utan retailerProductId

/** Utfall på HTTP-nivå. */
export type CallOutcome =
  | "ok" // 2xx (utom 202)
  | "blocked" // 429, 403, 202 eller 405 – troligen spärr/utmaning (captcha)
  | "auth" // 401 – ej inloggad
  | "not_found" // 404
  | "error"; // nätverksfel, 5xx, övriga 4xx, oläsbart svar

/**
 * Utfall för en enskild varuuppslagning. Skiljer "spärrad" från "varan saknas".
 *  - found:    träff med pris
 *  - no_match: HTTP 200 men ingen träff → varan saknas på riktigt
 *  - blocked:  429/403/202/405 → vi vet inte om varan finns
 *  - error:    nätverksfel/5xx/oläsbart → vi vet inte om varan finns
 *  - not_checked: ingen uppslagning gjordes (t.ex. ingen ICA-flik öppen)
 */
export type LookupStatus =
  | "found"
  | "no_match"
  | "blocked"
  | "error"
  | "not_checked";

/**
 * Statuskoder som vi tolkar som att ICA spärrar/utmanar oss.
 *
 * 405 ingår sedan körningen 2026-12-17: 44 decorate-anrop gick bra (200) och därefter
 * svarade ICA 405 på samma PUT-anrop medan en captcha visades i webbläsaren. AWS WAF
 * svarar så på fetch/XHR när en captcha krävs. Att 405 räknades som vanligt fel gjorde
 * att tillägget fortsatte skicka ytterligare 20 anrop in i captchan.
 */
export const BLOCKED_STATUSES: readonly number[] = [202, 403, 405, 429];

/** Status 0 används när inget giltigt HTTP-svar fanns (nätverksfel, oläsbar body). */
export const NO_RESPONSE_STATUS = 0;

/** Fönstret för den misstänkta gränsen: 5 minuter. */
export const RATE_WINDOW_MS = 5 * 60 * 1000;

/**
 * Misstänkt gräns per fönster. OBEKRÄFTAD siffra – används bara för att varna i
 * popupen, aldrig som en garanti. Justera när den faktiska gränsen är känd.
 */
export const SUSPECTED_LIMIT_PER_WINDOW = 80;

/** Rå anropspost från (injicerade) skript – ingen klassificering gjord ännu. */
export interface RawCall {
  kind: CallKind;
  /** HTTP-status, eller 0 om inget giltigt svar */
  status: number;
  /** Tidsstämpel (ms) när anropet startade */
  at: number;
  /** Bara för sökningar: hittades varan i svaret? */
  matched?: boolean;
  /** Retry-After från ICA i sekunder, om den fanns */
  retryAfterSec?: number;
  /**
   * Värdet i svarshuvudet x-amzn-waf-action om det fanns (t.ex. "captcha" /
   * "challenge") – visar att det är en WAF-utmaning och inte ett vanligt fel.
   */
  waf?: string;
}

/**
 * Tolkar Retry-After (antingen sekunder eller ett HTTP-datum) till sekunder.
 * Returnerar undefined om värdet saknas eller inte går att tolka.
 */
export function parseRetryAfter(
  value: string | null | undefined,
  now: number = Date.now()
): number | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v);
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return undefined;
  return Math.max(0, Math.ceil((t - now) / 1000));
}

/** Klassificerad anropspost. */
export interface CallRecord extends RawCall {
  outcome: CallOutcome;
}

export function isBlockedStatus(status: number): boolean {
  return BLOCKED_STATUSES.includes(status);
}

/** Klassificerar en HTTP-statuskod. */
export function classifyStatus(status: number): CallOutcome {
  if (isBlockedStatus(status)) return "blocked";
  if (status === 401) return "auth";
  if (status === 404) return "not_found";
  if (status >= 200 && status < 300) return "ok";
  return "error";
}

/** Översätter ett sökanrop till utfallet för varan (spärrad ≠ saknas). */
export function lookupStatusFor(call: RawCall): LookupStatus {
  switch (classifyStatus(call.status)) {
    case "ok":
      return call.matched ? "found" : "no_match";
    case "blocked":
      return "blocked";
    default:
      return "error";
  }
}

/** True när en vara inte kunde kontrolleras (vi vet alltså inte om den saknas). */
export function isUnverified(lookup: LookupStatus | undefined): boolean {
  return lookup === "blocked" || lookup === "error" || lookup === "not_checked";
}

// ─── Recorder ────────────────────────────────────────────────────────────────

/** Samlar anrop under en operation (en jämförelse eller en korgkontroll). */
export interface CallRecorder {
  record(call: RawCall): void;
  recordAll(calls: readonly RawCall[]): void;
  /** Kopia av alla klassificerade poster, i inspelningsordning. */
  records(): CallRecord[];
}

export function createCallRecorder(): CallRecorder {
  const log: CallRecord[] = [];
  const record = (call: RawCall): void => {
    log.push({ ...call, outcome: classifyStatus(call.status) });
  };
  return {
    record,
    recordAll: (calls) => calls.forEach(record),
    records: () => [...log],
  };
}

// ─── Fönster-räkning (för 80/5 min-hypotesen) ────────────────────────────────

/** Antal anrop som startade inom de senaste `windowMs` räknat från `now`. */
export function countInWindow(
  records: readonly Pick<RawCall, "at">[],
  now: number,
  windowMs: number = RATE_WINDOW_MS
): number {
  return records.filter((r) => r.at > now - windowMs && r.at <= now).length;
}

/** Högsta antal anrop i något glidande fönster på `windowMs`. */
export function peakInWindow(
  records: readonly Pick<RawCall, "at">[],
  windowMs: number = RATE_WINDOW_MS
): number {
  const times = records.map((r) => r.at).sort((a, b) => a - b);
  let peak = 0;
  let start = 0;
  for (let end = 0; end < times.length; end++) {
    while (times[end] - times[start] >= windowMs) start++;
    peak = Math.max(peak, end - start + 1);
  }
  return peak;
}

/**
 * Slår ihop nya poster med den persisterade loggen (chrome.storage.session) och
 * beskär gamla poster. Service workern kan dödas mitt i en körning, så loggen
 * måste ligga i storage – inte i minnet – för att kunna räkna anrop per 5 min.
 */
export function mergeCallLog(
  previous: readonly CallRecord[],
  added: readonly CallRecord[],
  now: number,
  maxAgeMs: number = 60 * 60 * 1000,
  maxRecords: number = 2000
): CallRecord[] {
  const merged = [...previous, ...added].filter((r) => r.at > now - maxAgeMs);
  merged.sort((a, b) => a.at - b.at);
  return merged.length > maxRecords ? merged.slice(merged.length - maxRecords) : merged;
}

// ─── Första spärren (passiv mätning av hypotesen "~80 anrop / 5 min") ────────

/** Var i anropsföljden den första spärren kom – bevismaterial för/mot gränsen. */
export interface FirstBlock {
  /** Statuskoden på det första spärrade anropet (429, 403, 405 eller 202) */
  status: number;
  /** Antal anrop i den här körningen som startat före det spärrade anropet */
  callsBefore: number;
  /** Alla anrop (även andra operationer) de 5 minuter före det spärrade anropet */
  callsInPrev5Min: number;
}

/**
 * Hittar första spärrade anropet (efter starttid). Anropen går parallellt, så
 * `callsBefore` är en ungefärlig siffra – anrop som startade samma millisekund
 * kan hamna på någondera sidan. Duger för att avgöra om gränsen ligger runt 80.
 *
 * @param records   den här körningens poster
 * @param windowLog hela den persisterade loggen (för 5-minutersräkningen)
 */
export function findFirstBlock(
  records: readonly CallRecord[],
  windowLog: readonly CallRecord[] = records
): FirstBlock | null {
  const sorted = [...records].sort((a, b) => a.at - b.at);
  const idx = sorted.findIndex((r) => r.outcome === "blocked");
  if (idx < 0) return null;
  const hit = sorted[idx];
  return {
    status: hit.status,
    callsBefore: idx,
    callsInPrev5Min: windowLog.filter(
      (r) => r.at < hit.at && r.at >= hit.at - RATE_WINDOW_MS
    ).length,
  };
}

// ─── Rapport ─────────────────────────────────────────────────────────────────

/** Sammanfattning som popupen visar efter en jämförelse. */
export interface CallReport {
  /** Totalt antal anrop i den här operationen */
  total: number;
  byKind: Partial<Record<CallKind, number>>;
  /** Antal per statuskod ("200", "429", "0" = inget giltigt svar) */
  byStatus: Record<string, number>;
  byOutcome: Record<CallOutcome, number>;
  /** Anrop klassade som spärr (429/403/405/202) */
  blocked: number;
  /** Sökningar som svarade 200 utan träff – varan saknas på riktigt */
  noMatch: number;
  /** Butiker där båda sortimentsanropen misslyckades (visas annars som "allt saknas") */
  failedCatalogueStores: number;
  /** Hur många butiker som jämfördes, av hur många som fanns (butiksbegränsning) */
  storesCompared: number;
  storesAvailable: number;
  /** True om varusökningen hoppades över (ingen ICA-flik öppen) */
  searchSkipped: boolean;
  /** Om budgeten pausade körningen: tidpunkt (epoch ms) då anrop får prövas igen */
  pausedUntil: number | null;
  /** Hur mycket som kom från sparade priser i stället för nya anrop (saknas i äldre rapporter) */
  cache?: CacheReport;
  /**
   * Varor där korgens pris i hemmabutiken är LÄGRE än det prisuppslaget visar (t.ex. ett
   * Stammis-pris som uppslaget inte innehåller). Jämförelsen kan då överskatta dem.
   */
  priceGapItems?: number;
  /** ICA:s sida avvisade anropen med CSRF-fel (token förlegad) – ladda om ICA-fliken */
  csrfFailed?: boolean;
  /** Högsta antal anrop i något 5-minutersfönster under den här körningen */
  peakIn5Min: number;
  /** Alla anrop de senaste 5 min, inkl. andra operationer (t.ex. korgkontroll) */
  callsLast5Min: number;
  /** Första spärren i körningen, eller null om ingen spärr kom */
  firstBlock: FirstBlock | null;
  startedAt: number;
  finishedAt: number;
}

/** Hur mycket av körningen som kom från cachen. */
export interface CacheReport {
  catalogueHits: number;
  searchHits: number;
  /** Prisuppslag (vara i butik) från cachen – saknas i äldre rapporter */
  decoratedHits?: number;
  oldestAt: number | null;
}

export interface ReportOptions {
  priceGapItems?: number;
  csrfFailed?: boolean;
  failedCatalogueStores?: number;
  storesCompared?: number;
  storesAvailable?: number;
  searchSkipped?: boolean;
  pausedUntil?: number | null;
  cache?: CacheReport;
  /**
   * Antal VAROR (inte anrop) där sökningen svarade utan träff. Behövs eftersom flera
   * varor kan dela ett sökanrop; om det saknas räknas anrop utan träff.
   */
  noMatchItems?: number;
  /** Antal anrop senaste 5 min enligt den persisterade loggen */
  callsLast5Min?: number;
  /** Hela den persisterade loggen, för 5-minutersräkningen vid första spärren */
  windowLog?: readonly CallRecord[];
  now?: number;
}

export function buildCallReport(
  records: readonly CallRecord[],
  options: ReportOptions = {}
): CallReport {
  const now = options.now ?? Date.now();
  const byKind: Partial<Record<CallKind, number>> = {};
  const byStatus: Record<string, number> = {};
  const byOutcome: Record<CallOutcome, number> = {
    ok: 0,
    blocked: 0,
    auth: 0,
    not_found: 0,
    error: 0,
  };
  let noMatch = 0;

  for (const r of records) {
    byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
    byStatus[String(r.status)] = (byStatus[String(r.status)] ?? 0) + 1;
    byOutcome[r.outcome] += 1;
    if (r.kind === "search" && r.outcome === "ok" && !r.matched) noMatch += 1;
  }

  const times = records.map((r) => r.at).filter((t) => t > 0);
  return {
    total: records.length,
    byKind,
    byStatus,
    byOutcome,
    blocked: byOutcome.blocked,
    noMatch: options.noMatchItems ?? noMatch,
    failedCatalogueStores: options.failedCatalogueStores ?? 0,
    storesCompared: options.storesCompared ?? 0,
    storesAvailable: options.storesAvailable ?? 0,
    searchSkipped: options.searchSkipped ?? false,
    pausedUntil: options.pausedUntil ?? null,
    ...(options.cache ? { cache: options.cache } : {}),
    ...(options.priceGapItems !== undefined ? { priceGapItems: options.priceGapItems } : {}),
    ...(options.csrfFailed ? { csrfFailed: true } : {}),
    peakIn5Min: peakInWindow(records),
    callsLast5Min: options.callsLast5Min ?? countInWindow(records, now),
    firstBlock: findFirstBlock(records, options.windowLog ?? records),
    startedAt: times.length ? Math.min(...times) : now,
    finishedAt: now,
  };
}
