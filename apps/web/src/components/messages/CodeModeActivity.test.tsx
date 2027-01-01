// @vitest-environment ctrl-dom
import { deferred } from "@rakazo/core/test-async";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import * as spaceRpc from "../../lib/query/space-rpc";
import { CodeModeDetails } from "./CodeModeActivity";

it("shares the pending activity load across close and reopen, then retries a failure", async () => {
  const load = deferred<[]>();
  const activity = vi.fn().mockReturnValueOnce(load.promise).mockResolvedValue([]);
  const rpc = { threads: { codeModeActivity: activity } } as unknown as ReturnType<
    typeof spaceRpc.useSpaceRpc
  >;
  vi.spyOn(spaceRpc, "useSpaceRpc").mockReturnValue(rpc);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(<CodeModeDetails message={{ id: "message", threadId: "thread" }} />);
    });
    const toggle = () => act(async () => host.querySelector("button")!.click());
    await toggle();
    await toggle();
    await toggle();
    expect(activity).toHaveBeenCalledTimes(1);
    await act(async () => {
      load.reject(new Error("offline"));
    });
    await toggle();
    await toggle();
    expect(activity).toHaveBeenCalledTimes(2);
    await toggle();
    await toggle();
    expect(activity).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
