// @vitest-environment jsdom

import { deferred } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "../../components/ErrorBoundary";
import {
  beginComposerDraftSubmission,
  forgetBotDrafts,
  forgetUnsavedDrafts,
  readComposerDraft,
  setComposerUnsavedWork,
  settleComposerDraftSubmission,
  subscribeComposerDraftAccepted,
  writeComposerDraft,
} from "../composer/composer-draft";
import {
  holdChunkReload,
  importChunk,
  installPreloadRecovery,
  lazyComponent,
  readPreloadRecoveryState,
  recoveringByReload,
  recoveryReload,
} from "./preload-recovery";

const uninstalls: Array<() => void> = [];

afterEach(() => {
  for (const uninstall of uninstalls.splice(0)) uninstall();
  setComposerUnsavedWork({ sending: false, attachments: false });
  vi.unstubAllGlobals();
});

function createTarget(
  store = new Map<string, string>(),
  onLine = true,
  state = {},
  inCall = () => false,
) {
  let listener: EventListener | undefined;
  const reload = vi.fn();
  const target = {
    addEventListener: (_type: string, next: EventListener) => {
      listener = next;
    },
    removeEventListener: vi.fn(),
    location: { reload },
    navigator: { onLine },
    sessionStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    },
  };
  uninstalls.push(installPreloadRecovery(target as unknown as Window, () => state, inCall));
  /** What Vite's preload helper does when a chunk is missing: announce it, then reject unless cancelled. */
  const failChunk = async <T,>(): Promise<T> => {
    const event = new Event("vite:preloadError", { cancelable: true });
    listener?.(event);
    if (event.defaultPrevented) return undefined as T;
    throw new Error("Failed to fetch dynamically imported module");
  };
  return { failChunk, reload };
}

async function settled(promise: Promise<unknown>) {
  const pending = Symbol("pending");
  const result = await Promise.race([
    promise.then(
      () => "resolved",
      () => "rejected",
    ),
    new Promise((resolve) => setTimeout(() => resolve(pending), 10)),
  ]);
  return result === pending ? "pending" : result;
}

describe("preload recovery", () => {
  it("arms overlay restoration only for an automatic reload and consumes it once", async () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      removeItem: (key: string) => {
        store.delete(key);
      },
    };
    const state = { settings: true, integrations: false };
    const { failChunk } = createTarget(store, true, state);
    expect(readPreloadRecoveryState(storage)).toEqual({});
    void importChunk(failChunk);
    expect(readPreloadRecoveryState(storage)).toEqual(state);
    expect(readPreloadRecoveryState(storage)).toEqual({});
    expect(Number(store.get("rk:preload-recovery"))).toBeGreaterThan(0);
  });

  it("does not block startup when session storage access is restricted", () => {
    const target = {
      get sessionStorage(): Storage {
        throw new Error("Storage is restricted");
      },
    };
    expect(() => installPreloadRecovery(target as Window)()).not.toThrow();
  });

  it("ignores malformed recovery state", () => {
    const store = new Map([["rk:preload-recovery-state", "invalid"]]);
    expect(
      readPreloadRecoveryState({
        getItem: (key: string) => store.get(key) ?? null,
        removeItem: (key: string) => {
          store.delete(key);
        },
      }),
    ).toEqual({});
    expect(store.size).toBe(0);
  });

  it("reloads once and holds every failed import pending instead of resolving undefined", async () => {
    const { failChunk, reload } = createTarget();

    const first = importChunk(failChunk);
    const second = importChunk(failChunk);

    expect(await settled(first)).toBe("pending");
    expect(await settled(second)).toBe("pending");
    expect(reload).toHaveBeenCalledOnce();
    expect(recoveringByReload()).toBe(true);
  });

  it("lets a failure after the recovery reload reach the error boundary", async () => {
    const { failChunk, reload } = createTarget(
      new Map([["rk:preload-recovery", String(Date.now())]]),
    );

    await expect(importChunk(failChunk)).rejects.toThrow("dynamically imported module");
    expect(reload).not.toHaveBeenCalled();
    expect(recoveringByReload()).toBe(false);
  });

  it("leaves an offline failure to the error boundary instead of reloading", async () => {
    const { failChunk, reload } = createTarget(new Map(), false);

    await expect(importChunk(failChunk)).rejects.toThrow("dynamically imported module");
    expect(reload).not.toHaveBeenCalled();
  });

  it("keeps the original import failure when the reload guard cannot be read", async () => {
    const store = new Map<string, string>();
    const { reload } = createTarget(store);
    vi.spyOn(store, "get").mockImplementation(() => {
      throw new DOMException("Storage is restricted", "SecurityError");
    });
    const failure = new TypeError("Importing a module script failed.");
    const caught = vi.fn();
    expect(await renderLazy(() => Promise.reject(failure), caught)).toBe("failed");
    expect(caught.mock.calls[0]?.[0]).toBe(failure);
    expect(reload).not.toHaveBeenCalled();
  });

  it("leaves the error to the app when storage cannot save the reload guard", async () => {
    const store = new Map<string, string>();
    vi.spyOn(store, "set").mockImplementation(() => {
      throw new DOMException("Storage is full", "QuotaExceededError");
    });
    const { failChunk, reload } = createTarget(store);

    expect(recoveryReload()).toBe(false);
    await expect(importChunk(failChunk)).rejects.toThrow("dynamically imported module");
    expect(reload).not.toHaveBeenCalled();
    expect(recoveringByReload()).toBe(false);
  });

  it("still reloads if only the optional overlay snapshot exceeds the storage quota", () => {
    const store = new Map<string, string>();
    const set = store.set.bind(store);
    vi.spyOn(store, "set").mockImplementation((key, value) => {
      if (key === "rk:preload-recovery-state") {
        throw new DOMException("Storage is full", "QuotaExceededError");
      }
      return set(key, value);
    });
    const { reload } = createTarget(store);

    expect(recoveryReload()).toBe(true);
    expect(reload).toHaveBeenCalledOnce();
    expect(Number(store.get("rk:preload-recovery"))).toBeGreaterThan(0);
  });

  it("passes through imports that load", async () => {
    createTarget();
    await expect(importChunk(async () => ({ value: 1 }))).resolves.toEqual({ value: 1 });
  });

  async function renderLazy(failChunk: () => Promise<() => ReactNode>, onCaughtError = vi.fn()) {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const Section = lazyComponent(failChunk);
    const container = document.createElement("div");
    const root = createRoot(container, { onCaughtError });
    await act(async () => {
      root.render(
        <ErrorBoundary fallback="failed">
          <Suspense fallback="loading">
            <Section />
          </Suspense>
        </ErrorBoundary>,
      );
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    const text = container.textContent;
    act(() => root.unmount());
    return text;
  }

  it("keeps a stale lazy component on its loading state while the page reloads", async () => {
    const { failChunk, reload } = createTarget();

    expect(await renderLazy(failChunk)).toBe("loading");
    expect(reload).toHaveBeenCalledOnce();
  });

  it.each(["native", "vite"])("preserves attachments on a %s chunk failure", async (source) => {
    const { reload, failChunk } = createTarget();
    setComposerUnsavedWork({ sending: false, attachments: true });
    const load =
      source === "vite"
        ? failChunk
        : async () => {
            throw new TypeError("Importing a module script failed.");
          };
    expect(await renderLazy(load)).toBe("failed");
    expect(reload).not.toHaveBeenCalled();
    setComposerUnsavedWork({ sending: false, attachments: false });
    await renderLazy(load);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("leaves optional native import errors with their caller", async () => {
    const { reload } = createTarget();
    const failure = new TypeError("Importing a module script failed.");
    await expect(importChunk(() => Promise.reject(failure))).rejects.toBe(failure);
    expect(reload).not.toHaveBeenCalled();
  });

  it("leaves chunk failures to the boundary until the computer closes", async () => {
    const { reload, failChunk } = createTarget();
    const release = holdChunkReload();
    try {
      expect(await renderLazy(failChunk)).toBe("failed");
      expect(reload).not.toHaveBeenCalled();
    } finally {
      release();
    }
    expect(await renderLazy(failChunk)).toBe("loading");
    expect(reload).toHaveBeenCalledOnce();
  });

  it("protects a call and a draft that failed to persist until both are safe", async () => {
    let calling = true;
    const { reload, failChunk } = createTarget(new Map(), true, {}, () => calling);
    expect(await renderLazy(failChunk)).toBe("failed");
    calling = false;
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is full", "QuotaExceededError");
    });
    try {
      writeComposerDraft("chat", "still editing");
      expect(await renderLazy(failChunk)).toBe("failed");
      expect(reload).not.toHaveBeenCalled();
    } finally {
      full.mockRestore();
      writeComposerDraft("chat", "");
    }
    expect(await renderLazy(failChunk)).toBe("loading");
  });

  it("retires an accepted memory-only draft without deleting another tab's edit", async () => {
    const { reload, failChunk } = createTarget();
    writeComposerDraft("chat", "other edit");
    const accepted = vi.fn();
    const unsubscribe = subscribeComposerDraftAccepted("chat", accepted);
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage is full", "QuotaExceededError");
    });
    try {
      const sent = beginComposerDraftSubmission("chat", "sent");
      const reopened = vi.fn();
      const close = subscribeComposerDraftAccepted("chat", reopened);
      settleComposerDraftSubmission("chat", sent, true);
      close();
      expect(reopened).toHaveBeenCalledWith("sent");
      expect(accepted).toHaveBeenCalledWith("sent");
      expect(readComposerDraft("chat")).toBe("other edit");
      expect(await renderLazy(failChunk)).toBe("loading");
      expect(reload).toHaveBeenCalledOnce();
    } finally {
      full.mockRestore();
      unsubscribe();
      writeComposerDraft("chat", "");
    }
  });

  it("protects a cleared draft until deletion succeeds", async () => {
    const { failChunk } = createTarget();
    writeComposerDraft("chat", "discard");
    const denied = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("Denied", "SecurityError");
    });
    try {
      writeComposerDraft("chat", "");
      expect(await renderLazy(failChunk)).toBe("failed");
    } finally {
      denied.mockRestore();
      writeComposerDraft("chat", "");
    }
    expect(await renderLazy(failChunk)).toBe("loading");
  });

  it("releases only cleared or deleted drafts when storage is unavailable", async () => {
    const { failChunk } = createTarget();
    for (const key of ["bot:a:private", "bot:a:shared", "group:a", "group:dissolved", "bot:ab"]) {
      writeComposerDraft(key, "draft", null);
    }
    forgetBotDrafts("a", ["dissolved"]);
    writeComposerDraft("bot:ab", "", null);
    expect(await renderLazy(failChunk)).toBe("failed");
    forgetUnsavedDrafts({ groupId: "a" });
    expect(await renderLazy(failChunk)).toBe("loading");
  });

  it.each([29_999, 30_000])(
    "counts the cooldown from startup after a slow reload on first failure after %i ms",
    (delay) => {
      const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
      try {
        const store = new Map<string, string>();
        createTarget(store);
        expect(recoveryReload()).toBe(true);
        uninstalls.pop()?.();
        now.mockReturnValue(160_000);
        createTarget(store);
        now.mockReturnValue(160_000 + delay);
        expect(recoveryReload()).toBe(delay === 30_000);
      } finally {
        now.mockRestore();
      }
    },
  );

  it("restarts the cooldown when the clock moves backward", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
    try {
      const { reload } = createTarget(new Map([["rk:preload-recovery", "200000"]]));
      expect(recoveryReload()).toBe(false);
      now.mockReturnValue(129_999);
      expect(recoveryReload()).toBe(false);
      now.mockReturnValue(130_000);
      expect(recoveryReload()).toBe(true);
      expect(reload).toHaveBeenCalledOnce();
    } finally {
      now.mockRestore();
    }
  });

  it("ignores a native rejection after the lazy view closed", async () => {
    const { reload } = createTarget();
    const load = deferred<() => ReactNode>();
    await renderLazy(() => load.promise);
    await act(async () => load.reject(new TypeError("Importing a module script failed.")));
    expect(reload).not.toHaveBeenCalled();
  });

  it("reloads for a chunk failure that Vite did not announce", async () => {
    const { reload } = createTarget();
    const missingChunk = async (): Promise<() => ReactNode> => {
      throw new TypeError("Failed to fetch dynamically imported module: https://x/assets/a.js");
    };

    await renderLazy(missingChunk);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("does not reload for an error that is not a missing chunk", async () => {
    const { reload } = createTarget();

    expect(await renderLazy(() => Promise.reject(new Error("boom")))).toBe("failed");
    expect(reload).not.toHaveBeenCalled();
  });

  it("reloads again once the last recovery reload is past the cooldown", async () => {
    // The guard outlived its cooldown (its clearing timer never ran, as in a frozen background tab).
    const earlier = String(Date.now() - 31_000);
    const { failChunk, reload } = createTarget(new Map([["rk:preload-recovery", earlier]]));

    expect(await renderLazy(failChunk)).toBe("loading");
    expect(reload).toHaveBeenCalledOnce();
  });

  it("shows the error fallback when the loop guard stops another reload", async () => {
    const { failChunk, reload } = createTarget(
      new Map([["rk:preload-recovery", String(Date.now())]]),
    );

    expect(await renderLazy(failChunk)).toBe("failed");
    expect(reload).not.toHaveBeenCalled();
  });
});
