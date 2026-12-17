import React from "react";
import type { PartialComparison } from "../api/types";
import { summarizeResult } from "../utils/resultSummary";

function formatPrice(amount: number): string {
  return amount.toLocaleString("sv-SE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/**
 * Delresultat som visas medan jämförelsen pågår: billigast hittills och hur många butiker
 * som återstår. Slutresultatet ersätter det när alla butiker är klara (eller körningen pausats).
 */
export default function PartialResultsPanel({ partial }: { partial: PartialComparison | null }) {
  if (!partial) return null;
  const s = summarizeResult(partial.result);
  if (s.compared === 0) return null;

  return (
    <div className="rounded-lg border border-blue-100 bg-blue-50 px-3 py-2 text-[11px] text-blue-900 leading-snug space-y-0.5">
      <p className="font-semibold">
        Delresultat: {s.compared} av {s.total} butiker jämförda
      </p>
      {s.cheapest && (
        <p>
          Billigast hittills: <span className="font-semibold">{s.cheapest.storeName}</span>,{" "}
          {formatPrice(s.cheapest.totalPrice)} kr
          {s.saving > 0 ? ` (${formatPrice(s.saving)} kr billigare än din butik)` : ""}.
        </p>
      )}
      <p className="text-blue-700">
        {s.pending} butik{s.pending !== 1 ? "er" : ""} återstår – en billigare kan fortfarande dyka upp.
      </p>
    </div>
  );
}
