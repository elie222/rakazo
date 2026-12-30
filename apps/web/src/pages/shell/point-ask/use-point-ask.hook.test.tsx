// @vitest-environment ctrl-dom

import type { Bot, Me, RakazoDesktopPointAskState } from "@rakazo/contracts";
import { onlineManager } from "@tanstack/react-query";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { spaceQueries } from "../../../lib/query/query";
import { createQueryRoot } from "../../../lib/query/query-root.test-support";
import { loadPointAskUi } from "./point-ask-lazy";
import { usePointAsk } from "./use-point-ask";

const chunk = await vi.hoisted(async () => (await import("@rakazo/core/test-async")).deferred());
vi.mock("./point-ask-chunk", async (original) => {
  await chunk.promise;
  return original();
});

it("gives the desktop its owner and bots before the panel chunk loads, then catches up with a missed pick", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let current: RakazoDesktopPointAskState | null = null;
  const listeners = new Set<(state: RakazoDesktopPointAskState) => void>();
  const setBots = vi.fn(async () => {});
  vi.stubGlobal("rakazoDesktop", {
    pointAsk: {
      state: async () => current,
      onState: (listener: (state: RakazoDesktopPointAskState) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      setBots,
      close: vi.fn(async () => {}),
    },
  });
  window.rakazoDesktop = (globalThis as { rakazoDesktop?: Window["rakazoDesktop"] }).rakazoDesktop;
  const bots = [
    { id: "a", name: "A", color: "#123456", conversationMode: "private", updatedAt: "2026-12-01" },
  ] as unknown as Bot[];
  const me = { userId: "u", spaceId: "s" } as Me;
  let seen: ReturnType<typeof usePointAsk> = null;
  let activeBotId: string | undefined;
  const navigate = vi.fn((path: string) => {
    activeBotId = path.split("/").pop();
  });
  function Probe() {
    seen = usePointAsk({ bots, activeBotId, navigate, me });
    return null;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createQueryRoot(host);
  const push = (state: RakazoDesktopPointAskState) =>
    act(async () => {
      for (const listener of listeners) listener(state);
    });
  try {
    await act(async () => root.render(<Probe />));
    expect(seen!.Column).toBeUndefined();
    expect(setBots).toHaveBeenCalledWith(
      [{ id: "a", name: "A", color: "#123456", destination: '[null,"private",null]' }],
      "a",
      '["u","s"]',
    );
    chunk.resolve();
    await act(async () => void (await loadPointAskUi()));
    expect(seen!.Column).toBeDefined();
    await push({ session: 3, phase: "picking", botId: "a", sources: [] });
    await act(async () => root.render(<Probe />));
    current = {
      session: 3,
      phase: "composing",
      botId: "a",
      sources: [{ key: "k", source: { app: "Maps", role: "text", label: "Maps" } }],
    };
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(seen!.state.sources).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each([false, true])(
  "registers Live ownership while waiting for shared eligibility (cached %s)",
  async (cached) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const setBots = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    let push!: (state: RakazoDesktopPointAskState) => void;
    vi.stubGlobal("rakazoDesktop", {
      pointAsk: {
        state: async () => null,
        onState: (listener: typeof push) => {
          push = listener;
          return () => {};
        },
        setBots,
        close,
      },
    });
    window.rakazoDesktop = (
      globalThis as { rakazoDesktop?: Window["rakazoDesktop"] }
    ).rakazoDesktop;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createQueryRoot(host);
    const me = { userId: "cold", spaceId: "s" } as Me;
    const key = spaceQueries("cold", "s").spaces.members.list.queryKey({ input: { spaceId: "s" } });
    const grant = crypto.randomUUID();
    function Probe({ mode = "private" }: { mode?: string }) {
      const bots = [
        { id: "a", name: "A", conversationMode: mode, color: "#123456", threadId: "1" },
        { id: "b", name: "B", conversationMode: "shared", color: "#123456", threadId: "2" },
      ] as Bot[];
      usePointAsk({ bots, activeBotId: "b", navigate: vi.fn(), me });
      return null;
    }
    if (cached)
      root.queryClient.setQueryData(key, {
        spaceName: "Home",
        members: [],
        canManage: true,
        sharedPointAskGrant: null,
      });
    onlineManager.setOnline(false);
    try {
      await act(async () => root.render(<Probe />));
      expect(setBots).toHaveBeenCalledWith([], null, '["cold","s"]');
      expect(setBots).not.toHaveBeenCalledWith(expect.anything(), "a", expect.anything());
      await act(async () =>
        push({ phase: "composing", startLive: true, botId: null, session: 1, sources: [] }),
      );
      expect(close).not.toHaveBeenCalled();
      await act(async () => push({ phase: "picking", botId: null, session: 2, sources: [] }));
      await act(async () => {
        await root.queryClient.cancelQueries({ queryKey: key });
        root.queryClient.setQueriesData(
          { queryKey: key },
          {
            spaceName: "Home",
            members: [],
            canManage: true,
            sharedPointAskGrant: grant,
          },
        );
        root.render(<Probe />);
      });
      expect(setBots).toHaveBeenLastCalledWith(expect.any(Array), "b", expect.any(String));
      await act(async () => push({ phase: "picking", botId: "a", session: 2, sources: [] }));
      expect(setBots).toHaveBeenLastCalledWith(expect.any(Array), null, expect.any(String));
      await act(async () => root.render(<Probe mode="shared" />));
      expect(close).toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      root.queryClient.clear();
      onlineManager.setOnline(true);
      host.remove();
      vi.unstubAllGlobals();
    }
  },
);
