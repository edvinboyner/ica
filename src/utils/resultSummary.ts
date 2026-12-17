/**
 * Sammanfattar ett (del)resultat för popupen: hur många butiker som jämförts, hur många
 * som återstår och varför. Ren logik utan React, så texterna går att enhetstesta.
 */
import type { ComparisonResult, PendingReason, PendingStore } from "../api/types";

/** Svenska förklaringar till varför en butik inte jämförts. */
export const PENDING_REASON_LABEL: Record<PendingReason, string> = {
  not_reached: "Hann inte hämtas",
  blocked: "Spärrad av ICA",
  error: "Fel vid hämtning",
};

export interface ResultSummary {
  /** Butiker som skulle jämföras */
  total: number;
  /** Butiker med tolkbara priser */
  compared: number;
  /** Butiker som återstår */
  pending: number;
  /** True om något återstår – då är "billigast" bara billigast bland de jämförda */
  isPartial: boolean;
  /** Antal återstående per orsak */
  byReason: Record<PendingReason, number>;
  /** Billigaste butik bland de jämförda (som har ALLA jämförbara varor), annars null */
  cheapest: { storeId: string; storeName: string; totalPrice: number } | null;
  /** Besparing mot hemmabutiken bland de jämförda butikerna (0 om ingen) */
  saving: number;
}

export function summarizeResult(result: ComparisonResult): ResultSummary {
  const pendingStores: PendingStore[] = result.pendingStores ?? [];
  const compared = result.stores.length;
  const byReason: Record<PendingReason, number> = { not_reached: 0, blocked: 0, error: 0 };
  for (const p of pendingStores) byReason[p.reason] += 1;

  const cheapestStore = result.stores.find((s) => s.storeId === result.cheapestStoreId);
  const home = result.stores.find((s) => s.storeId === result.currentStoreId);
  const saving =
    home && cheapestStore && cheapestStore.storeId !== home.storeId
      ? Math.max(0, home.totalPrice - cheapestStore.totalPrice)
      : 0;

  return {
    total: result.storesTotal ?? compared + pendingStores.length,
    compared,
    pending: pendingStores.length,
    isPartial: pendingStores.length > 0,
    byReason,
    cheapest: cheapestStore
      ? { storeId: cheapestStore.storeId, storeName: cheapestStore.storeName, totalPrice: cheapestStore.totalPrice }
      : null,
    saving,
  };
}

/** Gruppera återstående butiker per orsak (spärrade först), för listan i popupen. */
export function groupPending(pending: readonly PendingStore[]): Array<{ reason: PendingReason; stores: PendingStore[] }> {
  const order: PendingReason[] = ["blocked", "error", "not_reached"];
  return order
    .map((reason) => ({
      reason,
      stores: pending
        .filter((p) => p.reason === reason)
        .sort((a, b) => a.storeName.localeCompare(b.storeName, "sv")),
    }))
    .filter((g) => g.stores.length > 0);
}
