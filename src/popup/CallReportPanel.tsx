import React from "react";
import {
  SUSPECTED_LIMIT_PER_WINDOW,
  type CallKind,
  type CallReport,
} from "../api/callLog";

/** Svenska namn för anropstyperna i detaljlistan. */
const KIND_LABELS: Record<CallKind, string> = {
  stores: "Butikslista",
  cart: "Varukorg",
  catalogue: "Sortiment",
  search: "Varusökning",
  decorate: "Priser per butik",
  entity_lookup: "ID-uppslag",
};

interface CallReportPanelProps {
  /** Rapport från senaste körningen, eller null om ingen finns än */
  report: CallReport | null;
}

/**
 * Visar hur många anrop körningen gjorde och vilka statuskoder som kom tillbaka.
 * Skiljer tydligt på "spärrad" (429/403/405/202) och "varan saknas" (200 utan träff).
 */
/** Klockslag (HH:MM) för när en sparad uppgift hämtades. */
function formatCacheClock(ms: number): string {
  return new Date(ms).toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit" });
}

export default function CallReportPanel({ report }: CallReportPanelProps) {
  if (!report || report.total === 0) return null;

  const overSuspectedLimit = report.callsLast5Min >= SUSPECTED_LIMIT_PER_WINDOW;
  const statusLine = Object.entries(report.byStatus)
    .sort(([a], [b]) => Number(a) - Number(b))
    // Status 0 = inget giltigt svar (nätverksfel eller oläsbart svar)
    .map(([status, n]) => `${status === "0" ? "inget svar" : status} ×${n}`)
    .join(", ");

  // Äldre rapporter i sessionen saknar de nya fälten – därför ?? nedan.
  const storesCompared = report.storesCompared ?? 0;
  const storesAvailable = report.storesAvailable ?? 0;

  return (
    <div className="space-y-2">
      {storesAvailable > storesCompared && (
        <div className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-[11px] text-gray-700 leading-snug">
          Jämförde {storesCompared} av {storesAvailable} butiker. Resten hann inte hämtas
          (paus, spärr eller fel). Det som redan hämtats är sparat, så kör om efter pausen
          så fortsätter jämförelsen där den slutade.
        </div>
      )}

      {report.cache &&
        (report.cache.catalogueHits > 0 ||
          report.cache.searchHits > 0 ||
          (report.cache.decoratedHits ?? 0) > 0) && (
        <div className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-[11px] text-gray-700 leading-snug">
          Sparade priser användes för{" "}
          {(report.cache.decoratedHits ?? 0) + report.cache.searchHits} varor i butiker
          (inga nya anrop för dem)
          {report.cache.oldestAt ? `, äldst från kl ${formatCacheClock(report.cache.oldestAt)}` : ""}.
          Sparade priser gäller i högst 6 timmar.
        </div>
      )}

      {report.searchSkipped && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900 leading-snug">
          Ingen ICA-flik var öppen, så priserna i de andra butikerna kunde inte hämtas. Varorna
          visas som &quot;Ej kontrollerad&quot;. Öppna handlaprivatkund.ica.se och kör om.
        </div>
      )}

      {report.csrfFailed && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900 leading-snug">
          ICA avvisade anropen eftersom sidans säkerhetstoken inte längre gäller (det är inte en
          spärr). Ladda om ICA-fliken och kör om.
        </div>
      )}

      {(report.priceGapItems ?? 0) > 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900 leading-snug">
          {report.priceGapItems} vara{report.priceGapItems !== 1 ? "r" : ""} har ett lägre pris i
          din korg än prisuppslaget visar (t.ex. ett Stammis-pris). Dessa kan vara överskattade
          i jämförelsen.
        </div>
      )}

      {report.pausedUntil != null && report.blocked === 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900 leading-snug">
          Körningen pausades av anropsbudgeten. Varor som inte hunnit kontrolleras visas som
          &quot;Ej kontrollerad&quot;.
        </div>
      )}

      {report.blocked > 0 && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[11px] text-red-800 leading-snug space-y-0.5">
          <p className="font-semibold">
            ICA verkar ha spärrat {report.blocked} av {report.total} anrop.
          </p>
          <p>
            Varor som inte kunde kontrolleras visas som &quot;Spärrad&quot; – inte som
            &quot;saknas&quot;. Priserna kan vara ofullständiga. Vänta några minuter innan du
            kör om. (403 kan också betyda att du blivit utloggad.)
          </p>
          {/* Äldre rapporter i sessionen saknar firstBlock – därför ?. */}
          {report.firstBlock && (
            <p className="tabular-nums">
              Första spärren: HTTP {report.firstBlock.status} efter ca{" "}
              {report.firstBlock.callsBefore} anrop (
              {report.firstBlock.callsInPrev5Min} de senaste 5 min).
            </p>
          )}
        </div>
      )}

      {report.failedCatalogueStores > 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900 leading-snug">
          {report.failedCatalogueStores} butik
          {report.failedCatalogueStores !== 1 ? "er" : ""} gav inga priser alls
          (anropen misslyckades) och utelämnas ur jämförelsen.
        </div>
      )}

      <details className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-[11px] text-gray-600">
        <summary className="cursor-pointer font-medium text-gray-700">
          Anropslogg: {report.total} anrop
          {report.blocked > 0 ? ` (${report.blocked} spärrade)` : ""}
        </summary>
        <dl className="mt-2 space-y-1 tabular-nums">
          <Row label="Senaste 5 min (alla anrop)" value={String(report.callsLast5Min)} />
          <Row label="Toppvärde i 5 min (denna körning)" value={String(report.peakIn5Min)} />
          {(Object.keys(KIND_LABELS) as CallKind[])
            .filter((k) => (report.byKind[k] ?? 0) > 0)
            .map((k) => (
              <Row key={k} label={KIND_LABELS[k]} value={String(report.byKind[k])} />
            ))}
          <Row label="Statuskoder" value={statusLine} />
          <Row
            label="Saknas på riktigt (200 utan träff)"
            value={String(report.noMatch)}
          />
          <Row label="Spärrade (429/403/405/202)" value={String(report.blocked)} />
        </dl>
        {overSuspectedLimit && (
          <p className="mt-2 text-amber-700">
            {report.callsLast5Min} anrop på 5 minuter ligger över den misstänkta gränsen på
            ca {SUSPECTED_LIMIT_PER_WINDOW} (obekräftad).
          </p>
        )}
      </details>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-3">
      <dt>{label}</dt>
      <dd className="text-right font-medium text-gray-800">{value}</dd>
    </div>
  );
}
