// Skydd mot "Extension context invalidated".
//
// När tillägget laddas om (⟳ på chrome://extensions) lever content-scriptet
// kvar i redan öppna ICA-flikar, men dess `chrome.runtime` är då avkopplat.
// Varje `chrome.runtime.sendMessage` kastar därefter
// "Extension context invalidated" – harmlöst, men det spammar konsolen.
// Här samlar vi det som behövs för att tyst sluta arbeta i ett sånt läge.
//
// OBS: Modulen får bara importeras av content.ts. Content-scriptet laddas som
// klassiskt script och kan inte dela chunkar med popup/service worker.

/** Minimal bit av chrome-API:t som vi använder (gör modulen lätt att testa). */
export interface RuntimeLike {
  id?: string;
  sendMessage: (message: unknown) => unknown;
}

/** Hämtar `chrome.runtime` utan att kasta om objektet saknas/är avkopplat. */
function getRuntime(): RuntimeLike | undefined {
  try {
    return typeof chrome !== "undefined" ? (chrome.runtime as unknown as RuntimeLike) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True så länge tillägget som injicerade scriptet fortfarande finns kvar.
 * Efter en omladdning blir `chrome.runtime.id` undefined (eller så kastar
 * själva åtkomsten).
 */
export function isExtensionContextValid(): boolean {
  try {
    return !!getRuntime()?.id;
  } catch {
    return false;
  }
}

/** Känner igen felet oavsett om det kastas eller kommer som avvisat löfte. */
export function isContextInvalidatedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /Extension context invalidated/i.test(msg);
}

/**
 * Skickar ett meddelande till service workern utan att någonsin kasta.
 *
 * @returns true om meddelandet lämnades över, false om kontexten är död
 *          (då anropas `onInvalidated` en gång så att anroparen kan städa).
 */
export function safeSendMessage(message: unknown, onInvalidated?: () => void): boolean {
  if (!isExtensionContextValid()) {
    onInvalidated?.();
    return false;
  }
  try {
    // I MV3 returnerar sendMessage ett löfte som kan avvisas asynkront.
    const result = getRuntime()?.sendMessage(message);
    if (result && typeof (result as Promise<unknown>).catch === "function") {
      (result as Promise<unknown>).catch((err: unknown) => {
        // "Receiving end does not exist" m.fl. är normala (service worker
        // sover/ingen lyssnare) och ignoreras; död kontext leder till städning.
        if (isContextInvalidatedError(err)) onInvalidated?.();
      });
    }
    return true;
  } catch (err) {
    if (isContextInvalidatedError(err)) onInvalidated?.();
    return false;
  }
}
