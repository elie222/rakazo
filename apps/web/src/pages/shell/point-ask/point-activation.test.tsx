// @vitest-environment jsdom

import type { Bot, Me, RakazoDesktopPointAskState } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { spaceQueries } from "../../../lib/query/query";
import { createQueryRoot } from "../../../lib/query/query-root.test-support";
import { PointAskLayout } from "./point-ask-layout";
import { loadPointAskUi } from "./point-ask-lazy";
import { usePointAsk } from "./use-point-ask";

const list = vi.fn();
vi.mock("../../../lib/query/rpc", async (original) => ({
  ...(await original<typeof import("../../../lib/query/rpc")>()),
  rpcForSpace: () => ({ spaces: { members: { list } } }),
}));

const bots = [
  { id: "private", name: "Private", conversationMode: "private", color: "#123456", threadId: "1" },
  { id: "shared", name: "Shared", conversationMode: "shared", color: "#123456", threadId: "2" },
] as Bot[];

it.each([
  "opt-in before notification",
  "503 and retry",
  "still ineligible",
  "explicit private",
  "active private",
])("preloaded Point and Ask destination: %s", async (scenario) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const setBots = vi.fn(async (_bots: unknown, _current: string | null, _owner: string) => {});
  const navigate = vi.fn();
  let push!: (state: RakazoDesktopPointAskState) => void;
  const bridge = {
    setBots,
    close: vi.fn(),
    layout: vi.fn(),
    state: async () => null,
    onState: (listener: typeof push) => {
      push = listener;
      return () => {};
    },
  };
  vi.stubGlobal("rakazoDesktop", { pointAsk: bridge });
  window.rakazoDesktop = (globalThis as { rakazoDesktop?: Window["rakazoDesktop"] }).rakazoDesktop;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createQueryRoot(host);
  root.queryClient.setDefaultOptions({ queries: { retry: 1, retryDelay: 0, staleTime: 30_000 } });
  const me = { userId: "test", spaceId: "s", phoneCallsEnabled: true } as Me;
  const key = spaceQueries("test", "s").spaces.members.list.queryKey({ input: { spaceId: "s" } });
  const prior = { spaceName: "Home", members: [], canManage: true, sharedPointAskGrant: null };
  root.queryClient.setQueryData(key, prior);
  const response = deferred<unknown>();
  list.mockReset().mockImplementation(() => response.promise);
  if (scenario === "503 and retry") {
    const unavailable = Object.assign(new Error("Service unavailable"), { status: 503 });
    list.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable);
  }
  const activeBotId = scenario === "active private" ? "private" : "shared";
  function Probe() {
    const point = usePointAsk({ bots, activeBotId, navigate, me, live: true })!;
    return (
      <PointAskLayout
        pointAsk={{ ...point, sending: false }}
        transcript={null}
        composer={<textarea />}
      />
    );
  }
  const activate = (botId: string | null) =>
    act(async () => push({ session: 3, phase: "composing", botId, sources: [] }));
  const settle = () =>
    act(async () => {
      for (let i = 0; i < 12; i++) await flush();
    });
  try {
    await loadPointAskUi();
    await act(async () => root.render(<Probe />));
    await settle();
    expect(list).not.toHaveBeenCalled();
    expect(setBots).toHaveBeenLastCalledWith([], null, expect.any(String));
    await activate(null);
    await settle();
    if (scenario === "active private") {
      expect(setBots).toHaveBeenLastCalledWith(expect.any(Array), "private", expect.any(String));
      return;
    }
    expect(
      setBots.mock.calls.every(
        ([choices, current]) => Array.isArray(choices) && !choices.length && current === null,
      ),
    ).toBe(true);
    expect(host.querySelector("textarea")).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
    if (scenario === "503 and retry") {
      expect(list).toHaveBeenCalledTimes(2);
      const retry = Array.from(host.querySelectorAll("button")).find(
        (button) => button.textContent === "Try again",
      );
      expect(retry).toBeDefined();
      await act(async () => retry!.click());
      expect(list).toHaveBeenCalledTimes(3);
    }
    if (scenario === "explicit private") await activate("private");
    response.resolve({
      ...prior,
      sharedPointAskGrant: scenario === "still ineligible" ? null : crypto.randomUUID(),
    });
    await settle();
    const expected =
      scenario === "explicit private"
        ? null
        : scenario === "still ineligible"
          ? "private"
          : "shared";
    expect(setBots).toHaveBeenLastCalledWith(expect.any(Array), expected, expect.any(String));
    if (expected === "shared") {
      await activate("shared");
      expect(navigate).not.toHaveBeenCalled();
      expect(host.querySelector("textarea")).not.toBeNull();
    }
  } finally {
    await act(async () => root.unmount());
    root.queryClient.clear();
    host.remove();
    vi.unstubAllGlobals();
  }
});
