// @vitest-environment jsdom
import type { RoutineHistory } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import { queryClient } from "../query/query";
import { useRoutineRuns } from "./routine-runs";

vi.mock("../api/api", () => ({
  rpc: vi.fn(),
  currentApiBase: () => "https://api.example",
  selectedSpaceId: () => "space-a",
  captureApiRequestContext: async () => ({}),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("expo-router", () => ({
  useFocusEffect: (effect: () => void) => useEffect(effect, [effect]),
  useIsFocused: () => true,
}));
vi.mock("../api/roster-signals", () => ({ useSpaceChanges: () => {} }));

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

it("keeps the last script while reading again, and drops it when that fails", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const failing = deferred<RoutineHistory>();
  const failingAgain = deferred<RoutineHistory>();
  vi.mocked(rpc)
    .mockResolvedValueOnce({ runs: [], nextCursor: null, script: { code: "return 1" } })
    .mockReturnValueOnce(failing.promise)
    .mockReturnValueOnce(failingAgain.promise);
  let history!: ReturnType<typeof useRoutineRuns>;
  function Probe() {
    history = useRoutineRuns("routine-1");
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const shows = (code: string | undefined, scriptFailed: boolean) =>
    act(() =>
      vi.waitFor(() =>
        expect([history.script?.code, history.scriptFailed]).toEqual([code, scriptFailed]),
      ),
    );
  try {
    await act(async () => root.render(createElement(Probe)));
    await shows("return 1", false);
    for (const [index, read] of [failing, failingAgain].entries()) {
      await act(async () => history.retry());
      await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(index + 2));
      await shows("return 1", false);
      await act(async () => read.reject(new Error("offline")));
      await shows(undefined, true);
    }
  } finally {
    act(() => root.unmount());
  }
});
