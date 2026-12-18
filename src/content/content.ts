// Content script: runs on handlaprivatkund.ica.se
// Reads storeId from multiple sources and relays it to the service worker

import { isExtensionContextValid, safeSendMessage } from "./contextGuard";

/** Deep-search an object for a key matching a pattern, returns first string found */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function deepFind(obj: any, keyPattern: RegExp, depth = 0): string | null {
  if (depth > 6 || obj === null || typeof obj !== "object") return null;
  for (const k of Object.keys(obj)) {
    if (keyPattern.test(k) && typeof obj[k] === "string" && obj[k].length > 3) {
      return obj[k] as string;
    }
    const found = deepFind(obj[k], keyPattern, depth + 1);
    if (found) return found;
  }
  return null;
}

/** Extract storeId from current page URL: /stores/{storeId}/... */
function storeIdFromUrl(): string | null {
  const m = window.location.pathname.match(/\/stores\/([^/]+)/);
  return m ? m[1] : null;
}

/** Extract storeId from __INITIAL_STATE__ (tries many known shapes + deep search) */
function storeIdFromInitialState(): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw = (window as any).__INITIAL_STATE__;
    if (!raw) return null;

    // Known paths
    const candidates = [
      raw?.data?.basket?.storeId,
      raw?.data?.store?.storeId,
      raw?.data?.storeId,
      raw?.store?.currentStore?.storeId,
      raw?.store?.storeId,
      raw?.basket?.storeId,
      raw?.storeId,
    ];
    for (const c of candidates) {
      if (typeof c === "string" && c.length > 3) return c;
    }

    // Fallback: deep search for any key containing "storeId" (case-insensitive)
    return deepFind(raw, /storeId/i);
  } catch {
    return null;
  }
}

/** Extract regionId from __INITIAL_STATE__ */
function regionIdFromInitialState(): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw = (window as any).__INITIAL_STATE__;
    if (!raw) return null;
    const candidates = [
      raw?.data?.basket?.regionId,
      raw?.data?.regionId,
      raw?.basket?.regionId,
      raw?.regionId,
    ];
    for (const c of candidates) {
      if (typeof c === "string" && c.length > 0) return c;
    }
    return deepFind(raw, /regionId/i);
  } catch {
    return null;
  }
}

function extractState(): { storeId: string | null; regionId: string | null } {
  const storeId = storeIdFromUrl() ?? storeIdFromInitialState();
  const regionId = regionIdFromInitialState();
  return { storeId, regionId };
}

// --- Livscykel -------------------------------------------------------------
// Om tillägget laddas om medan fliken är öppen blir detta script föräldralöst.
// Då kopplar vi bort alla lyssnare och slutar tyst (inga konsolfel).

let torndown = false;
let observer: MutationObserver | null = null;

/** Stänger av observer och lyssnare. Idempotent. */
function teardown(): void {
  if (torndown) return;
  torndown = true;
  observer?.disconnect();
  observer = null;
  window.removeEventListener("message", onWindowMessage);
  try {
    chrome.runtime.onMessage.removeListener(onRuntimeMessage);
  } catch {
    // chrome.runtime kan vara avkopplat – inget att städa då.
  }
}

/** Skickar meddelande; vid död kontext städas allt bort. */
function send(message: unknown): void {
  if (torndown) return;
  safeSendMessage(message, teardown);
}

function sendStateToBackground(): void {
  if (torndown) return;
  // Kolla kontexten först så vi inte ens läser sidans state i onödan.
  if (!isExtensionContextValid()) {
    teardown();
    return;
  }
  const { storeId, regionId } = extractState();
  if (storeId) {
    send({ type: "ICA_INITIAL_STATE", storeId, regionId });
  }
}

// Listen for requests from popup via service worker
function onRuntimeMessage(
  message: { type?: string },
  _sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void
): boolean {
  if (message?.type === "GET_INITIAL_STATE") {
    sendResponse(extractState());
  }
  return true;
}

// MAIN-world rebuild script cannot use chrome.* — forward progress via postMessage.
// Only the three known rebuild message types are allowed through to prevent
// arbitrary page scripts from sending unexpected messages to the service worker.
const ALLOWED_MSG_TYPES = new Set(["REBUILD_STARTED", "REBUILD_PROGRESS", "REBUILD_COMPLETE"]);

function onWindowMessage(event: MessageEvent): void {
  if (event.source !== window) return;
  const d = event.data as { __icaExt?: boolean; type?: string } | null;
  if (!d || d.__icaExt !== true || typeof d.type !== "string") return;
  if (!ALLOWED_MSG_TYPES.has(d.type)) return;
  const { __icaExt: _x, ...msg } = d as Record<string, unknown>;
  send(msg);
}

if (isExtensionContextValid()) {
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  window.addEventListener("message", onWindowMessage);

  // Send immediately if page is loaded
  sendStateToBackground();

  // Also send when navigation occurs (SPA)
  observer = new MutationObserver(() => {
    sendStateToBackground();
  });
  observer.observe(document.body, { childList: true, subtree: false });
}
