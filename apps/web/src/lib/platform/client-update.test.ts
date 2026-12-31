import type { Deferred } from "@rakazo/core/test-async";
import { deferred, flush } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../query/rpc", () => ({ onRpcResponse: () => () => {} }));
vi.mock("../calls/call-session", () => ({ getSnapshot: () => null }));

import {
  composerBlocksRequiredReload,
  writeComposerDraft,
  writeDraftCitations,
} from "../composer/composer-draft";
import type { ClientUpdateDeps } from "./client-update";
import {
  CLIENT_UPDATE_CHECK_SPACING_MS,
  CLIENT_UPDATE_IDLE_MS,
  CLIENT_UPDATE_REQUIRED_RETRIES,
  CLIENT_UPDATE_SPREAD_MS,
  createClientUpdates,
} from "./client-update";

const OLD = "20261022090000";
const NEW = "20261022100000";
const NEWER = "20261022110000";

function setup(overrides: Partial<ClientUpdateDeps> = {}) {
  let now = 0;
  const store = new Map<string, string>();
  const listeners = new Map<string, () => void>();
  let onResponse: (response: Response) => void = () => {};
  let tick: () => void = () => {};
  const doc = {
    visibilityState: "visible" as DocumentVisibilityState,
    focused: false,
    activeElement: null as unknown as Element | null,
    dialog: false,
  };
  const deps: ClientUpdateDeps = {
    build: OLD,
    document: {
      get visibilityState() {
        return doc.visibilityState;
      },
      get activeElement() {
        return doc.activeElement;
      },
      querySelector: (() => (doc.dialog ? {} : null)) as unknown as Document["querySelector"],
      hasFocus: () => doc.focused,
    },
    storage: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => void store.set(key, value),
      removeItem: (key) => void store.delete(key),
    },
    listen: (type, listener) => {
      listeners.set(type, listener);
      return () => listeners.delete(type);
    },
    responses: (listener) => {
      onResponse = listener;
      return () => {};
    },
    servedBuild: vi.fn(async () => NEW as string | null),
    reload: vi.fn(() => true),
    holdsUnsavedWork: vi.fn(() => false),
    blocksRequiredReload: vi.fn(() => false),
    offerReload: vi.fn(),
    hasUnsentDraft: vi.fn(() => false),
    now: () => now,
    random: () => 0,
    setInterval: (callback) => {
      tick = callback;
      return 1;
    },
    clearInterval: () => {},
    ...overrides,
  };
  const updates = createClientUpdates(deps);
  const stop = updates.install();
  return {
    deps,
    doc,
    store,
    updates,
    stop,
    advance: (ms: number) => {
      now += ms;
    },
    fire: (type: string) => listeners.get(type)?.(),
    idleTick: () => tick(),
    reply: (status: number, build?: string) =>
      onResponse(new Response(null, { status, headers: build ? { "x-rakazo-build": build } : {} })),
  };
}
afterEach(() => vi.restoreAllMocks());

describe("client updates", () => {
  it("waits for a safe moment instead of reloading a visible tab at once", async () => {
    const { deps, reply, fire, doc } = setup();
    reply(200, NEW);
    await flush();
    expect(deps.reload).not.toHaveBeenCalled();
    doc.visibilityState = "hidden";
    fire("visibilitychange");
    await flush();
    expect(deps.reload).toHaveBeenCalledOnce();
  });

  it("reloads a tab that stays hidden after the web server confirms the newer build", async () => {
    const build = deferred<string | null>();
    const servedBuild = vi.fn(() => build.promise);
    const { deps, doc, updates, idleTick } = setup({ servedBuild });
    doc.visibilityState = "hidden";
    updates.noteServerBuild(NEW);
    idleTick();
    expect(servedBuild).toHaveBeenCalledOnce();
    expect(deps.reload).not.toHaveBeenCalled();
    build.resolve(NEW);
    await flush();
    expect(deps.reload).toHaveBeenCalledOnce();
  });

  it("reloads tabs left hidden or idle at their own moment after a deploy", async () => {
    for (const visibilityState of ["hidden", "visible"] as const) {
      const { deps, doc, reply, idleTick, advance } = setup({ random: () => 0.9 });
      doc.visibilityState = visibilityState;
      reply(200, NEW);
      advance(CLIENT_UPDATE_SPREAD_MS * 0.9 - 1);
      idleTick();
      await flush();
      expect(deps.servedBuild).not.toHaveBeenCalled();
      advance(1);
      idleTick();
      await flush();
      expect(deps.reload).toHaveBeenCalledOnce();
    }
  });

  it("defers the update when the tab becomes visible during the build check", async () => {
    const build = deferred<string | null>();
    const servedBuild = vi.fn(async () => NEW as string | null).mockReturnValueOnce(build.promise);
    const { deps, doc, reply, fire, store, advance } = setup({ servedBuild });
    reply(200, NEW);
    doc.visibilityState = "hidden";
    fire("visibilitychange");
    expect(servedBuild).toHaveBeenCalledOnce();

    doc.visibilityState = "visible";
    fire("visibilitychange");
    build.resolve(NEW);
    await flush();
    expect(deps.reload).not.toHaveBeenCalled();
    expect(store.size).toBe(0);

    advance(CLIENT_UPDATE_CHECK_SPACING_MS);
    doc.visibilityState = "hidden";
    fire("visibilitychange");
    await flush();
    expect(servedBuild).toHaveBeenCalledTimes(2);
    expect(deps.reload).toHaveBeenCalledOnce();
  });

  it("ignores the same, older, and malformed builds", async () => {
    const { deps, doc, updates } = setup();
    doc.visibilityState = "hidden";
    for (const build of [OLD, "20261001000000", "3c6e209", null, ""])
      updates.noteServerBuild(build);
    await flush();
    expect(deps.servedBuild).not.toHaveBeenCalled();
    expect(deps.reload).not.toHaveBeenCalled();
  });

  it("never reloads while a field holds typed text, a dialog is open, or work is unsaved", async () => {
    const holdsUnsavedWork = vi.fn(() => true);
    const { deps, doc, updates, fire } = setup({ holdsUnsavedWork });
    doc.visibilityState = "hidden";
    updates.noteServerBuild(NEW);
    fire("visibilitychange");
    holdsUnsavedWork.mockReturnValue(false);
    doc.activeElement = { value: "half a sentence" } as unknown as Element;
    fire("visibilitychange");
    doc.activeElement = { value: "" } as unknown as Element;
    doc.dialog = true;
    fire("visibilitychange");
    await flush();
    expect(deps.reload).not.toHaveBeenCalled();
    doc.dialog = false;
    fire("visibilitychange");
    await flush();
    expect(deps.reload).toHaveBeenCalledOnce();
  });

  it("reloads after idle only when unfocused and with no unsent draft", async () => {
    const hasUnsentDraft = vi.fn(() => true);
    const { deps, doc, updates, advance, idleTick, fire } = setup({ hasUnsentDraft });
    doc.focused = true;
    updates.noteServerBuild(NEW);
    advance(CLIENT_UPDATE_IDLE_MS - 1);
    idleTick();
    advance(1);
    idleTick();
    await flush();
    expect(deps.reload).not.toHaveBeenCalled();
    hasUnsentDraft.mockReturnValue(false);
    idleTick();
    await flush();
    expect(deps.reload).not.toHaveBeenCalled();
    doc.focused = false;
    fire("keydown");
    advance(CLIENT_UPDATE_IDLE_MS - 1);
    idleTick();
    await flush();
    expect(deps.reload).not.toHaveBeenCalled();
    advance(1);
    idleTick();
    await flush();
    expect(deps.reload).toHaveBeenCalledOnce();
  });

  it("defers an idle update when the window gains focus during the build check", async () => {
    const build = deferred<string | null>();
    const servedBuild = vi.fn(() => build.promise);
    const { deps, doc, updates, advance, idleTick } = setup({ servedBuild });
    updates.noteServerBuild(NEW);
    advance(CLIENT_UPDATE_IDLE_MS);
    idleTick();
    expect(servedBuild).toHaveBeenCalledOnce();
    doc.focused = true;
    build.resolve(NEW);
    await flush();
    expect(deps.reload).not.toHaveBeenCalled();
  });

  it("waits while the web server still serves the old build, checking at most every 30s", async () => {
    const servedBuild = vi.fn(async () => OLD as string | null);
    const { deps, doc, updates, advance, fire } = setup({ servedBuild });
    doc.visibilityState = "hidden";
    updates.noteServerBuild(NEW);
    fire("visibilitychange");
    await flush();
    fire("visibilitychange");
    await flush();
    expect(servedBuild).toHaveBeenCalledOnce();
    expect(deps.reload).not.toHaveBeenCalled();
    servedBuild.mockResolvedValue(NEW);
    advance(CLIENT_UPDATE_CHECK_SPACING_MS);
    fire("visibilitychange");
    await flush();
    expect(deps.reload).toHaveBeenCalledOnce();
  });

  it("never reloads twice for the same build pair, even across the reload", async () => {
    const first = setup();
    first.doc.visibilityState = "hidden";
    first.updates.noteServerBuild(NEW);
    first.fire("visibilitychange");
    await flush();
    expect(first.deps.reload).toHaveBeenCalledOnce();
    // The page came back on the same old bundle (a cache, or a desktop bundled renderer).
    const store = first.store;
    const again = setup({
      storage: {
        getItem: (key) => store.get(key) ?? null,
        setItem: (key, value) => void store.set(key, value),
        removeItem: (key) => void store.delete(key),
      },
    });
    again.doc.visibilityState = "hidden";
    again.updates.noteServerBuild(NEW);
    again.idleTick();
    again.updates.updateRequired();
    await flush();
    expect(again.deps.reload).not.toHaveBeenCalled();
    // A later deployment is a new target and gets one more try.
    vi.mocked(again.deps.servedBuild).mockResolvedValue(NEWER);
    again.advance(CLIENT_UPDATE_CHECK_SPACING_MS);
    again.updates.noteServerBuild(NEWER);
    again.fire("visibilitychange");
    await flush();
    expect(again.deps.reload).toHaveBeenCalledOnce();
  });

  it("reloads at once when the server refuses this build", async () => {
    const { deps, reply } = setup();
    reply(426, NEW);
    await flush();
    expect(deps.reload).toHaveBeenCalledOnce();
    expect(deps.offerReload).not.toHaveBeenCalled();
  });

  it("holds a refused build's reload while work is in flight, then reloads once it is gone", async () => {
    const blocksRequiredReload = vi.fn(() => true);
    const { deps, doc, reply, idleTick } = setup({ blocksRequiredReload });
    reply(426);
    await flush();
    expect(deps.offerReload).toHaveBeenCalled();
    // Held work longer than the rollout retries does not use them up.
    for (let i = 0; i <= CLIENT_UPDATE_REQUIRED_RETRIES; i++) idleTick();
    await flush();
    blocksRequiredReload.mockReturnValue(false);
    doc.activeElement = { value: "typing" } as unknown as Element;
    idleTick();
    await flush();
    doc.activeElement = null;
    doc.dialog = true;
    idleTick();
    await flush();
    expect(deps.reload).not.toHaveBeenCalled();
    doc.dialog = false;
    idleTick();
    await flush();
    expect(deps.reload).toHaveBeenCalledOnce();
  });

  it.each(["text", "citation"])(
    "offers a manual reload while an unfocused %s draft exists only in memory",
    async (kind) => {
      const { deps, reply, idleTick } = setup({
        blocksRequiredReload: composerBlocksRequiredReload,
      });
      if (kind === "text") writeComposerDraft("unsaved", "keep me", null);
      else
        writeDraftCitations("unsaved", [
          {
            page: { id: "p1", title: "Plan" },
            anchor: { section: "Schedule" },
            text: "Monday",
            comment: "Later",
          },
        ]);
      try {
        reply(426);
        await flush();
        expect(deps.reload).not.toHaveBeenCalled();
        expect(deps.offerReload).toHaveBeenCalledOnce();
      } finally {
        writeComposerDraft("unsaved", "", null);
        writeDraftCitations("unsaved", []);
      }
      idleTick();
      await flush();
      expect(deps.reload).toHaveBeenCalledOnce();
    },
  );

  it("reloads a refused build despite attachments, which the refused build cannot send", async () => {
    const { deps, reply } = setup({ holdsUnsavedWork: vi.fn(() => true) });
    reply(426);
    await flush();
    expect(deps.reload).toHaveBeenCalledOnce();
  });

  it("does not reload if the moment stopped being safe while it checked the server", async () => {
    let build!: Deferred<string | null>;
    const servedBuild = vi.fn(() => {
      build = deferred();
      return build.promise;
    });
    const { deps, doc, updates, fire } = setup({ servedBuild });
    doc.visibilityState = "hidden";
    updates.noteServerBuild(NEW);
    fire("visibilitychange");
    doc.dialog = true;
    build.resolve(NEW);
    await flush();
    expect(deps.reload).not.toHaveBeenCalled();
  });

  it("keeps a refused build's retry when work appears during its last check", async () => {
    let build!: Deferred<string | null>;
    const servedBuild = vi.fn(async () => OLD as string | null);
    const blocksRequiredReload = vi.fn(() => false);
    const { deps, reply, idleTick } = setup({ servedBuild, blocksRequiredReload });
    reply(426);
    await flush();
    for (let i = 1; i < CLIENT_UPDATE_REQUIRED_RETRIES; i++) {
      idleTick();
      await flush();
    }
    servedBuild.mockImplementation(() => {
      build = deferred();
      return build.promise;
    });
    idleTick();
    blocksRequiredReload.mockReturnValue(true);
    build.resolve(NEW);
    await flush();
    blocksRequiredReload.mockReturnValue(false);
    servedBuild.mockResolvedValue(NEW);
    idleTick();
    await flush();
    expect(deps.reload).toHaveBeenCalledOnce();
  });

  it("tries the same build pair again when the recovery guard refused the reload", async () => {
    const reload = vi.fn(() => false);
    const { doc, updates, advance, fire } = setup({ reload });
    doc.visibilityState = "hidden";
    updates.noteServerBuild(NEW);
    fire("visibilitychange");
    await flush();
    reload.mockReturnValue(true);
    advance(CLIENT_UPDATE_CHECK_SPACING_MS);
    fire("visibilitychange");
    await flush();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("keeps checking after a refusal while the rollout still serves the old build, then stops", async () => {
    const servedBuild = vi.fn(async () => OLD as string | null);
    const { deps, reply, idleTick } = setup({ servedBuild });
    reply(426);
    await flush();
    expect(deps.reload).not.toHaveBeenCalled();
    idleTick();
    await flush();
    servedBuild.mockResolvedValue(NEW);
    idleTick();
    await flush();
    expect(deps.reload).toHaveBeenCalledOnce();
    servedBuild.mockClear();
    for (let i = 0; i < CLIENT_UPDATE_REQUIRED_RETRIES + 2; i++) {
      idleTick();
      await flush();
    }
    expect(servedBuild.mock.calls.length).toBeLessThanOrEqual(CLIENT_UPDATE_REQUIRED_RETRIES);
  });

  it("stays off without a build id (the dev server)", async () => {
    const { deps, doc, updates } = setup({ build: "" });
    doc.visibilityState = "hidden";
    updates.noteServerBuild(NEW);
    updates.updateRequired();
    await flush();
    expect(deps.servedBuild).not.toHaveBeenCalled();
  });

  it("does not block updates when a checkbox, select, or button retains focus", async () => {
    for (const active of [
      { tagName: "INPUT", type: "checkbox", value: "on" },
      { tagName: "SELECT", value: "option-a" },
      { tagName: "BUTTON", value: "save" },
    ]) {
      const { deps, doc, reply, fire } = setup();
      doc.activeElement = active as unknown as Element;
      doc.visibilityState = "hidden";
      reply(200, NEW);
      fire("visibilitychange");
      await flush();
      expect(deps.reload).toHaveBeenCalledOnce();
    }
  });
});
