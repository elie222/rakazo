import { afterEach, describe, expect, it, vi } from "vitest";
import type { LifecycleHookContext, LifecycleHookHandler } from "./lifecycle-hooks.js";
import { evaluateLifecycleHooks } from "./lifecycle-hooks.js";

const baseCtx: LifecycleHookContext = {
  event: "pre_tool_call",
  toolName: "mcp_slack_post",
  spaceId: "space-1",
  botId: "bot-1",
  runId: "run-1",
};

afterEach(() => {
  vi.useRealTimers();
});

describe("evaluateLifecycleHooks", () => {
  it("allows when no hooks match", async () => {
    const hook: LifecycleHookHandler = {
      id: "other-event",
      event: "post_tool_call",
      run: vi.fn().mockResolvedValue({ decision: "deny" }),
    };
    expect(await evaluateLifecycleHooks([hook], baseCtx)).toEqual({ decision: "allow" });
    expect(hook.run).not.toHaveBeenCalled();
  });

  it("lets deny beat an earlier ask and supports prefix wildcards", async () => {
    const hooks: LifecycleHookHandler[] = [
      {
        id: "ask-mcp",
        event: "pre_tool_call",
        toolPattern: "mcp_*",
        run: vi.fn().mockResolvedValue({ decision: "ask", reason: "confirm external post" }),
      },
      {
        id: "deny-slack",
        event: "pre_tool_call",
        toolPattern: "mcp_slack_post",
        run: vi.fn().mockResolvedValue({ decision: "deny", reason: "blocked channel" }),
      },
    ];
    expect(await evaluateLifecycleHooks(hooks, baseCtx)).toEqual({
      decision: "deny",
      decidedBy: "deny-slack",
      reason: "blocked channel",
    });
  });

  it("returns ask when no hook denies", async () => {
    const hooks: LifecycleHookHandler[] = [
      {
        id: "ask-rule",
        event: "pre_ask_user",
        run: vi.fn().mockResolvedValue({ decision: "ask", reason: "needs review" }),
      },
      {
        id: "allow-rule",
        event: "pre_ask_user",
        run: vi.fn().mockResolvedValue({ decision: "allow" }),
      },
    ];
    expect(await evaluateLifecycleHooks(hooks, { ...baseCtx, event: "pre_ask_user" })).toEqual({
      decision: "ask",
      decidedBy: "ask-rule",
      reason: "needs review",
    });
  });

  it("fails closed on invalid output or thrown error by default, and skips when failClosed is false", async () => {
    const badOutput: LifecycleHookHandler = {
      id: "bad-output",
      event: "pre_tool_call",
      run: vi.fn().mockResolvedValue({ decision: "maybe" }),
    };
    expect(await evaluateLifecycleHooks([badOutput], baseCtx)).toEqual({
      decision: "deny",
      decidedBy: "bad-output",
      reason: 'Hook "bad-output" returned an invalid decision.',
    });

    const failOpen: LifecycleHookHandler = {
      id: "optional",
      event: "pre_tool_call",
      failClosed: false,
      run: vi.fn().mockRejectedValue(new Error("down")),
    };
    expect(await evaluateLifecycleHooks([failOpen], baseCtx)).toEqual({ decision: "allow" });
  });

  it("fails closed when a hook times out", async () => {
    vi.useFakeTimers();
    let aborted = false;
    const slow: LifecycleHookHandler = {
      id: "slow",
      event: "pre_tool_call",
      timeoutMs: 200,
      run: (_ctx, signal) =>
        new Promise(() => {
          signal.addEventListener("abort", () => {
            aborted = true;
          });
        }),
    };
    const promise = evaluateLifecycleHooks([slow], baseCtx);
    await vi.advanceTimersByTimeAsync(200);
    expect(await promise).toEqual({
      decision: "deny",
      decidedBy: "slow",
      reason: 'Hook "slow" timed out after 200ms',
    });
    expect(aborted).toBe(true);
  });
});
