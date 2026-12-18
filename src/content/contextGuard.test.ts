// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isContextInvalidatedError,
  isExtensionContextValid,
  safeSendMessage,
} from "./contextGuard";

/** Sätter en låtsas-`chrome` på globalThis. */
function setChrome(runtime: unknown): void {
  (globalThis as unknown as { chrome?: unknown }).chrome = runtime === undefined ? undefined : { runtime };
}

afterEach(() => {
  delete (globalThis as unknown as { chrome?: unknown }).chrome;
});

describe("isExtensionContextValid", () => {
  it("true när runtime.id finns", () => {
    setChrome({ id: "abc", sendMessage: vi.fn() });
    expect(isExtensionContextValid()).toBe(true);
  });

  it("false när runtime.id är undefined (omladdat tillägg)", () => {
    setChrome({ id: undefined, sendMessage: vi.fn() });
    expect(isExtensionContextValid()).toBe(false);
  });

  it("false när chrome saknas helt", () => {
    expect(isExtensionContextValid()).toBe(false);
  });

  it("false (utan att kasta) när åtkomst till runtime kastar", () => {
    (globalThis as unknown as { chrome: unknown }).chrome = {
      get runtime(): never {
        throw new Error("Extension context invalidated.");
      },
    };
    expect(isExtensionContextValid()).toBe(false);
  });
});

describe("safeSendMessage", () => {
  it("skickar när kontexten är giltig", () => {
    const sendMessage = vi.fn();
    setChrome({ id: "abc", sendMessage });
    const onInvalid = vi.fn();
    expect(safeSendMessage({ type: "X" }, onInvalid)).toBe(true);
    expect(sendMessage).toHaveBeenCalledWith({ type: "X" });
    expect(onInvalid).not.toHaveBeenCalled();
  });

  it("skickar inget och städar när kontexten är död", () => {
    const sendMessage = vi.fn();
    setChrome({ id: undefined, sendMessage });
    const onInvalid = vi.fn();
    expect(safeSendMessage({ type: "X" }, onInvalid)).toBe(false);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(onInvalid).toHaveBeenCalledTimes(1);
  });

  it("fångar synkront kast 'Extension context invalidated'", () => {
    setChrome({
      id: "abc",
      sendMessage: () => {
        throw new Error("Extension context invalidated.");
      },
    });
    const onInvalid = vi.fn();
    expect(() => safeSendMessage({ type: "X" }, onInvalid)).not.toThrow();
    expect(onInvalid).toHaveBeenCalledTimes(1);
  });

  it("kastar inte vidare andra synkrona fel och städar inte i onödan", () => {
    setChrome({
      id: "abc",
      sendMessage: () => {
        throw new Error("något annat");
      },
    });
    const onInvalid = vi.fn();
    expect(safeSendMessage({ type: "X" }, onInvalid)).toBe(false);
    expect(onInvalid).not.toHaveBeenCalled();
  });

  it("fångar avvisat löfte (ingen unhandled rejection) och städar vid död kontext", async () => {
    setChrome({
      id: "abc",
      sendMessage: () => Promise.reject(new Error("Extension context invalidated.")),
    });
    const onInvalid = vi.fn();
    expect(safeSendMessage({ type: "X" }, onInvalid)).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(onInvalid).toHaveBeenCalledTimes(1);
  });

  it("ignorerar normala avvisningar som 'Receiving end does not exist'", async () => {
    setChrome({
      id: "abc",
      sendMessage: () => Promise.reject(new Error("Receiving end does not exist.")),
    });
    const onInvalid = vi.fn();
    safeSendMessage({ type: "X" }, onInvalid);
    await new Promise((r) => setTimeout(r, 0));
    expect(onInvalid).not.toHaveBeenCalled();
  });
});

describe("isContextInvalidatedError", () => {
  it("känner igen både Error och sträng", () => {
    expect(isContextInvalidatedError(new Error("Extension context invalidated."))).toBe(true);
    expect(isContextInvalidatedError("Extension context invalidated")).toBe(true);
    expect(isContextInvalidatedError(new Error("annat"))).toBe(false);
    expect(isContextInvalidatedError(undefined)).toBe(false);
  });
});
