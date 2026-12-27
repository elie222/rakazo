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
  "mention request finishes first",
  "mention request finishes last",
  "rapid reactivation",
  "no active chat",
  "explicit private",
  "active private",
])("preloaded Point and Ask destination: %s", async (scenario) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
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
  const activeBotId =
    scenario === "active private"
      ? "private"
      : scenario === "no active chat"
        ? undefined
        : "shared";
  const old = deferred<unknown>();
  const overlap = scenario.startsWith("mention request");
  if (overlap || scenario === "rapid reactivation") list.mockImplementationOnce(() => old.promise);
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
    if (overlap) {
      // Same query and client used by composer mentions, started before the shortcut.
      void root.queryClient.fetchQuery({
        ...spaceQueries("test", "s").spaces.members.list.queryOptions({ input: { spaceId: "s" } }),
        staleTime: 0,
      });
      expect(list).toHaveBeenCalledTimes(1);
    }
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
    if (scenario === "rapid reactivation") {
      await act(async () => push({ session: 4, phase: "composing", botId: null, sources: [] }));
      old.resolve(prior);
      await settle();
      expect(list).toHaveBeenCalledTimes(2);
      expect(setBots).toHaveBeenLastCalledWith([], null, expect.any(String));
    }
    if (overlap) {
      expect(list).toHaveBeenCalledTimes(2);
      if (scenario.endsWith("first")) {
        old.resolve(prior);
        await settle();
        expect(setBots).toHaveBeenLastCalledWith([], null, expect.any(String));
        expect(navigate).not.toHaveBeenCalled();
      }
    }
    const choose = async () => {
      const button = Array.from(host.querySelectorAll("button")).find(
        (button) => button.textContent === "Ask Private privately",
      );
      expect(button).toBeDefined();
      await act(async () => button!.click());
      expect(setBots).toHaveBeenLastCalledWith(expect.any(Array), "private", expect.any(String));
      await activate("private");
    };
    if (scenario === "explicit private") await choose();
    response.resolve({
      ...prior,
      sharedPointAskGrant: ["still ineligible", "no active chat"].includes(scenario)
        ? null
        : crypto.randomUUID(),
    });
    await settle();
    if (scenario === "still ineligible") {
      expect(setBots).toHaveBeenLastCalledWith([], null, expect.any(String));
      expect(host.textContent).toContain("unavailable in this chat");
      expect(navigate).not.toHaveBeenCalled();
      await choose();
      expect(navigate).toHaveBeenCalledWith("/app/private");
    } else if (scenario === "explicit private") {
      expect(setBots).toHaveBeenLastCalledWith(expect.any(Array), null, expect.any(String));
      expect(navigate).toHaveBeenCalledWith("/app/private");
    } else if (scenario === "no active chat") {
      expect(setBots).toHaveBeenLastCalledWith(expect.any(Array), "private", expect.any(String));
    } else {
      if (scenario.endsWith("last")) {
        old.resolve(prior);
        await settle();
      }
      expect(setBots).toHaveBeenLastCalledWith(expect.any(Array), "shared", expect.any(String));
      expect(setBots.mock.calls.some(([, id]) => id === "private")).toBe(false);
      if (scenario === "rapid reactivation") return;
      await activate("shared");
      expect(navigate).not.toHaveBeenCalled();
      expect(host.querySelector("textarea")).not.toBeNull();
      await act(async () => push({ session: 4, phase: "panel", botId: "shared", sources: [] }));
      expect(bridge.close).not.toHaveBeenCalled();
      expect(setBots).toHaveBeenLastCalledWith(
        expect.arrayContaining([expect.objectContaining({ id: "shared" })]),
        null,
        expect.any(String),
      );
    }
  } finally {
    await act(async () => root.unmount());
    root.queryClient.clear();
    host.remove();
    vi.unstubAllGlobals();
  }
});
