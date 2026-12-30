import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import type { CuaToolClient } from "./cua-host-screen.js";
import { createCuaHostScreen } from "./cua-host-screen.js";
import type { HostScreenScope } from "./host-screen.js";

function fixture() {
  const scope: HostScreenScope = {
    botId: "bot",
    botName: "Pip",
    runId: "task",
    signal: new AbortController().signal,
  };
  const camera = { name: "Camera", pid: 42, running: true, bundle_id: "example.camera" };
  const state = {
    window: 7,
    control: 0,
    visible: true,
    takeover: false,
    allow: false,
    unanswered: false,
    missing: false,
    uncertain: false,
    revision: 0,
    row: "",
  };
  const controls = ["Gear", "Resolution", "3840x2160 30 fps"];
  const effects: string[] = [];
  const pointers: string[] = [];
  const mail = { focused: true, typed: 0 };
  const beforeLookup = vi.fn(async () => {});
  const client: CuaToolClient = {
    async call(name) {
      switch (name) {
        case "list_apps":
          await beforeLookup();
          return { structuredContent: { apps: [camera] } };
        case "list_windows":
          return {
            structuredContent: {
              windows: [{ pid: 42, window_id: state.window, is_on_screen: true }],
            },
          };
        case "get_window_state":
          return {
            structuredContent: {
              snapshot_id: String(++state.revision),
              tree_markdown:
                state.row ||
                `- [1] ${state.control ? "AXMenuItem" : "AXButton"} "${controls[state.control]}"`,
            },
          };
        default:
          effects.push(name);
          return {};
      }
    },
    async close() {},
  };
  const lifetime = new AbortController();
  const afterCommit = vi.fn(() => {});
  const approve = vi.fn(async () => state.allow);
  const screen = createCuaHostScreen({
    connect: async () => client,
    permissions: async () => {},
    selfPid: 99,
    control: (_pid, window) => {
      const observed = state.control;
      return {
        lifetime: lifetime.signal,
        stop() {},
        async request({ step, bot, label }) {
          if (step === "begin") expect(bot).toBe("Pip");
          if (state.takeover || state.window !== window) return { status: "stale" };
          if (step === "approve" && !(await approve()))
            return { status: state.unanswered ? "unanswered" : "denied" };
          if (step === "commit") afterCommit();
          if (step === "press") {
            if (state.missing || observed !== state.control || label !== controls[observed])
              return { status: "element_outside_target_window" };
            effects.push(String(label));
            if (state.visible) pointers.push(String(label));
            state.control++;
            if (state.uncertain) throw new Error("lost reply");
          }
          return { status: "ok" };
        },
      };
    },
  });
  const observe = () => screen.observe(scope, "Camera");
  const press = (owner = scope) => screen.act(owner, "Camera", [{ kind: "click", element: 1 }]);
  const key = () => screen.act(scope, "Camera", [{ kind: "key", key: "return" }]);
  return {
    scope,
    state,
    mail,
    observe,
    press,
    key,
    screen,
    approve,
    effects,
    pointers,
    beforeLookup,
    afterCommit,
    lifetime,
  };
}

describe("Mac window control", () => {
  it("keeps synthetic editor input separate through a background menu sequence", async () => {
    const f = fixture();
    await f.observe();
    for (let i = 0; i < 3; i++) {
      f.state.visible = i !== 1;
      const pending = f.press();
      if (f.mail.focused) f.mail.typed++;
      expect((await pending).completed).toBe(1);
    }
    expect(f.mail).toEqual({ focused: true, typed: 3 });
    expect(f.effects).toEqual(["Gear", "Resolution", "3840x2160 30 fps"]);
    expect(f.pointers).toEqual(["Gear", "3840x2160 30 fps"]);
    expect(f.approve).not.toHaveBeenCalled();
    await f.screen.close();
  });
  it.each(["AXLink", "AXTab", "AXTextField"])(
    "requires one Allow for a numbered %s",
    async (role) => {
      const f = fixture();
      f.state.row = `- [1] ${role} "Example"`;
      await f.observe();
      expect((await f.press()).completed).toBe(0);
      expect(f.effects).toEqual([]);
      await f.observe();
      f.state.allow = true;
      expect((await f.press()).completed).toBe(1);
      expect(f.effects).toEqual(["click"]);
      expect(f.approve).toHaveBeenCalledTimes(2);
      await f.screen.close();
    },
  );
  it("presses a description-only button without foreground control", async () => {
    const f = fixture();
    f.state.row = "- [1] AXButton (Gear)";
    const view = await f.screen.observe({ ...f.scope, live: true }, "Camera");
    expect(view.backgroundPressElements).toEqual([1]);
    expect((await f.press()).completed).toBe(1);
    expect(f.effects).toEqual(["Gear"]);
    expect(f.approve).not.toHaveBeenCalled();
    await f.screen.close();
  });
  it.each(['- [2] AXLink "Help"', '- [1] AXLink "Help"\n- [1] AXButton "Gear"'])(
    "refuses missing or ambiguous numbers without a fallback",
    async (row) => {
      const f = fixture();
      f.state.row = row;
      f.state.allow = true;
      await f.observe();
      expect((await f.press()).completed).toBe(0);
      expect(f.approve).not.toHaveBeenCalled();
      expect(f.effects).toEqual([]);
      await f.screen.close();
    },
  );
  it("invalidates on takeover, requires a new read and refuses a dismissed menu", async () => {
    const f = fixture();
    await f.observe();
    f.state.takeover = true;
    expect((await f.press()).completed).toBe(0);
    f.state.takeover = false;
    expect((await f.press()).completed).toBe(0);
    await f.observe();
    expect((await f.press()).completed).toBe(1);
    f.state.missing = true;
    expect((await f.press()).error).toBe("element_outside_target_window");
    expect(f.effects).toEqual(["Gear"]);
    await f.screen.close();
  });
  it("does not retry a lost press or reuse it across tasks", async () => {
    const f = fixture();
    await f.observe();
    expect((await f.press({ ...f.scope, runId: "other" })).completed).toBe(0);
    f.state.uncertain = true;
    expect((await f.press()).error).toContain("uncertain");
    expect((await f.press()).completed).toBe(0);
    expect(f.effects).toEqual(["Gear"]);
    await f.screen.close();
  });
  it("rejects stale snapshots and unavailable or expired decisions", async () => {
    const f = fixture();
    await f.observe();
    expect((await f.press({ ...f.scope, snapshot: "expired" })).completed).toBe(0);
    await f.observe();
    f.approve.mockRejectedValueOnce(new Error("unavailable"));
    expect((await f.key()).completed).toBe(0);
    await f.observe();
    const time = vi.spyOn(performance, "now").mockReturnValue(0);
    f.approve.mockImplementationOnce(async () => {
      time.mockReturnValue(16_000);
      return true;
    });
    try {
      expect((await f.key()).completed).toBe(0);
    } finally {
      time.mockRestore();
    }
    expect(f.effects).toEqual([]);
    await f.screen.close();
  });
  it("tells an unanswered Allow prompt apart from a declined one", async () => {
    const f = fixture();
    await f.observe();
    expect((await f.key()).error).toContain("declined");
    f.state.unanswered = true;
    await f.observe();
    expect((await f.key()).error).toContain("Nobody answered the Allow prompt");
    expect(f.effects).toEqual([]);
    await f.screen.close();
  });
  it("does not retarget a delayed press to a newly observed control", async () => {
    const f = fixture();
    await f.observe();
    const lookup = deferred<void>();
    f.beforeLookup.mockImplementationOnce(() => lookup.promise);
    const delayed = f.press();
    f.state.control++;
    await f.observe();
    lookup.resolve();
    expect((await delayed).completed).toBe(0);
    expect(f.effects).toEqual([]);
    await f.screen.close();
  });
  it("cancels a pending Allow when a newer observation supersedes it", async () => {
    const f = fixture();
    await f.observe();
    const shown = deferred<void>();
    const decision = deferred<boolean>();
    f.approve.mockImplementationOnce(() => {
      shown.resolve();
      return decision.promise;
    });
    const pending = f.key();
    await shown.promise;
    await f.observe();
    decision.resolve(true);
    expect((await pending).completed).toBe(0);
    expect(f.effects).toEqual([]);
    await f.screen.close();
  });
  it("cancels a committed action if takeover arrives before dispatch", async () => {
    const f = fixture();
    f.state.allow = true;
    await f.observe();
    f.afterCommit.mockImplementationOnce(() => queueMicrotask(() => f.lifetime.abort()));
    expect((await f.key()).completed).toBe(0);
    expect(f.afterCommit).toHaveBeenCalledOnce();
    expect(f.effects).toEqual([]);
    await f.screen.close();
  });
  it("gates the driver on one Allow and revalidates the window after it", async () => {
    const f = fixture();
    await f.observe();
    expect((await f.key()).completed).toBe(0);
    f.state.allow = true;
    expect((await f.key()).completed).toBe(0);
    await f.observe();
    f.approve.mockImplementationOnce(async () => {
      f.state.window++;
      return true;
    });
    expect((await f.key()).completed).toBe(0);
    await f.observe();
    expect((await f.key()).completed).toBe(1);
    f.state.allow = false;
    expect((await f.key()).completed).toBe(0);
    expect(f.effects).toEqual(["press_key"]);
    await f.screen.close();
  });
  it("distinguishes denied approval from a stale window on approve", async () => {
    const f = fixture();
    await f.observe();
    const declined = await f.key();
    expect(declined.completed).toBe(0);
    expect(declined.error).toContain("Allow");
    expect(declined.error).not.toContain("observe again");

    await f.observe();
    f.state.takeover = true;
    const stale = await f.key();
    expect(stale.completed).toBe(0);
    expect(stale.error).toContain("observe again");
    expect(stale.error).not.toContain("Allow");
    await f.screen.close();
  });
});
