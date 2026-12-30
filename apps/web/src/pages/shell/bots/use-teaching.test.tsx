// @vitest-environment ctrl-dom
import { deferred, flush } from "@rakazo/core/test-async";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useTeaching } from "./use-teaching";

it.each(["stop", "refresh"])(
  "leaves the next computer alone after switching during %s",
  async (phase) => {
    const gate = deferred();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const activeBotId = { current: "a" };
    const closeComputer = vi.fn();
    const refresh = vi.fn(async (_id: string) => {
      if (phase === "refresh") await gate.promise;
    });
    const stop = vi.fn(async () => {
      if (phase === "stop") await gate.promise;
    });
    let teaching!: ReturnType<typeof useTeaching>;
    function Probe() {
      teaching = useTeaching({
        activeId: activeBotId.current,
        activeBotId,
        closeComputer,
        rpc: { skills: { stop } },
        queries: {},
        refreshThreadRef: { current: refresh },
        thread: {
          taughtSkillsBotId: activeBotId.current,
          taughtSkills: [{ id: activeBotId.current, status: "recording" }],
        },
      } as unknown as Parameters<typeof useTeaching>[0]);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(<Probe />));
      let pending!: Promise<void>;
      await act(async () => {
        pending = teaching.stopTeaching();
        await flush();
      });
      expect(stop).toHaveBeenCalledWith({ skillId: "a" });
      expect(refresh).toHaveBeenCalledTimes(phase === "refresh" ? 1 : 0);
      expect(teaching.teachBusy).toBe(true);
      activeBotId.current = "b";
      await act(async () => root.render(<Probe />));
      expect(teaching.teachBusy).toBe(false);
      activeBotId.current = "a";
      await act(async () => root.render(<Probe />));
      expect(teaching.teachBusy).toBe(true);
      activeBotId.current = "b";
      await act(async () => root.render(<Probe />));
      await act(async () => {
        gate.resolve();
        await pending;
      });
      expect(refresh).toHaveBeenCalledTimes(phase === "refresh" ? 1 : 0);
      expect(closeComputer).not.toHaveBeenCalled();
      expect(teaching.teachBusy).toBe(false);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);
