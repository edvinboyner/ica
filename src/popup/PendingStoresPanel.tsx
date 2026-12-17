import React from "react";
import type { ComparisonResult } from "../api/types";
import { PENDING_REASON_LABEL, groupPending, summarizeResult } from "../utils/resultSummary";

interface PendingStoresPanelProps {
  result: ComparisonResult;
}

/**
 * Visar tydligt när resultatet är ofullständigt: hur många butiker som jämförts, vilka som
 * återstår och varför. Renderar ingenting när alla butiker är jämförda.
 */
export default function PendingStoresPanel({ result }: PendingStoresPanelProps) {
  const summary = summarizeResult(result);
  if (!summary.isPartial) return null;
  const groups = groupPending(result.pendingStores ?? []);

  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900 leading-snug space-y-1">
      <p className="font-semibold">
        Delresultat: {summary.compared} av {summary.total} butiker jämförda
      </p>
      <p>
        Billigast och besparing gäller bara de jämförda butikerna. {summary.pending} butik
        {summary.pending !== 1 ? "er" : ""} återstår. Det som redan hämtats är sparat, så när du
        kör om hämtas bara de som saknas.
      </p>
      <details>
        <summary className="cursor-pointer font-medium">Visa butiker som inte jämförts</summary>
        <div className="mt-1 space-y-1.5">
          {groups.map((g) => (
            <div key={g.reason}>
              <p className="font-medium">
                {PENDING_REASON_LABEL[g.reason]} ({g.stores.length})
              </p>
              <ul className="list-disc pl-4">
                {g.stores.map((s) => (
                  <li key={s.storeId}>{s.storeName}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}
