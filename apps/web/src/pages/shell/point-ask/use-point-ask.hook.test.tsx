// @vitest-environment jsdom

import type { Bot, Me, RakazoDesktopPointAskState } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { usePointAsk } from "./use-point-ask";

it("catches up with a pick whose push it missed when its window is shown", async () => {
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
    { id: "a", name: "A", color: "", conversationMode: "private", updatedAt: "2026-12-01" },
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
  const root = createRoot(host);
  const push = (state: RakazoDesktopPointAskState) =>
    act(async () => {
      for (const listener of listeners) listener(state);
    });
  try {
    await act(async () => root.render(<Probe />));
    expect(setBots).toHaveBeenCalledWith(expect.anything(), "a", '["u","s"]');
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
