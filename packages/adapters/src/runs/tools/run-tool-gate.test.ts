import type * as Core from "@rakazo/core";
import { callClientNonce, realtimeHandoffClientNonce } from "@rakazo/core";
import type * as Db from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { approvalPausedToolResult } from "../../approvals/approval-effect.js";
import { gateToolCall } from "./run-tool-gate.js";
import type { ToolRequest } from "./run-tool-request.js";

const plans = vi.hoisted(() => [] as string[]);
const reviewOnly = vi.hoisted(() => [] as (boolean | undefined)[]);
vi.mock("@rakazo/core", async (importOriginal) => {
  const core = await importOriginal<typeof Core>();
  return {
    ...core,
    planActionGate: (input: Parameters<typeof core.planActionGate>[0]) => {
      const plan = core.planActionGate(input);
      plans.push(plan);
      reviewOnly.push(input.reviewOnly);
      return plan;
    },
  };
});
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof Db>()),
  recordAuditEvent: vi.fn(async () => {}),
}));
// Recording the effect a person answers is where an ask begins; the test stops there.
vi.mock("../lifecycle/run-effects.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recordEffect: vi.fn(async () => {
    throw new Error("asks the user");
  }),
}));

const loginUse = {
  kind: "login" as const,
  login: "work",
  site: "https://login.example.test",
  title: "login.example.test",
  fields: ["Password"],
  savedAt: "2026-09-01T00:00:01.000Z",
};

const delegationChain = (nonces: (string | null)[] = []) =>
  vi.fn(async ({ where }: { where: { id: string } }) => {
    const level = Number(where.id.replace("origin-", ""));
    if (!(level < nonces.length)) return null;
    return {
      sourceMessage: { clientNonce: nonces[level] },
      delegatedFromRunId: level + 1 < nonces.length ? `origin-${level + 1}` : null,
    };
  });

function gate(options: {
  trigger?: string;
  tool?: string;
  callClientNonce?: string;
  delegatedFrom?: (string | null)[];
  auto?: boolean;
  neverAsk?: boolean;
  rule?: "always_allow" | "deny";
  asks?: boolean;
}) {
  const name = options.tool ?? "browser_act";
  const args =
    name === "browser_act"
      ? { actions: [{ kind: "fill_secret", ref: "e1", secret: "work", field: "Password" }] }
      : {};
  const executionId = JSON.stringify(["pi-tool", "main", "call-1"]);
  const request: ToolRequest = {
    name,
    args,
    executionId,
    connectorCall: { tool: name, args, executionId, route: undefined },
    effectRequest: args,
    resolvedTool: undefined,
    catalogRemapped: false,
    nextApprovedTool: undefined,
    approvedEffectKey: undefined,
    replayEffectToolName: name,
    fleetSummary: undefined,
    heldForApproval: false,
    settingsChange: false,
    ignoresAllowRules: false,
    purchase: undefined,
    cardUse: undefined,
    loginUse: options.asks === false || name !== "browser_act" ? undefined : loginUse,
  };
  const ctx = {
    deps: {
      prisma: {
        run: { findFirst: delegationChain(options.delegatedFrom) },
        attempt: { count: async () => 1 },
      },
      autoReview: async () => "pass",
    },
    run: {
      id: "run-1",
      userId: "user-1",
      spaceId: "space-1",
      trigger: options.trigger ?? "user",
      delegatedFromRunId: options.delegatedFrom?.length ? "origin-0" : null,
    },
    runId: "run-1",
    bot: { id: "bot-1", name: "Helper" },
    thread: { id: "thread-1" },
    context: { signal: new AbortController().signal },
    source: {
      ownerStartedRun: true,
      voiceCall: Boolean(options.callClientNonce),
      callClientNonce: options.callClientNonce ?? null,
    },
    tools: { connector: new Map(), connectedPlugins: [] },
    state: {
      tainted: false,
      effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] },
    },
    trust: {
      receivedOutsideMessage: async () => false,
      loadApprovalRules: async () =>
        options.rule ? [{ effect: options.rule, matchKind: "tool", matchValue: name }] : [],
      loadAutoReviewPreference: async () => ({
        enabled: Boolean(options.auto),
        skipApprovals: Boolean(options.neverAsk),
      }),
    },
  };
  return gateToolCall(ctx as never, request, undefined).then(
    (outcome) => outcome,
    (error: Error) => error.message,
  );
}

describe("gateToolCall: a login that asks first", () => {
  beforeEach(() => {
    plans.length = 0;
  });

  it("asks the user every time in Ask and Auto, even over an Always allow rule", async () => {
    for (const options of [{}, { rule: "always_allow" as const }]) {
      plans.length = 0;
      expect(await gate(options)).toBe("asks the user");
      expect(plans).toEqual(["ask"]);
    }
  });

  it("runs it without asking in Never ask", async () => {
    plans.length = 0;
    await gate({ neverAsk: true });
    expect(plans).toEqual(["allow"]);
  });

  it("asks in a webhook run too, where the card expires if nobody answers", async () => {
    plans.length = 0;
    expect(await gate({ trigger: "webhook" })).toBe("asks the user");
    expect(plans).toEqual(["ask"]);
  });

  it("is refused by a rule that blocks the tool", async () => {
    expect(await gate({ rule: "deny" })).toEqual({
      result: { error: expect.stringContaining("is blocked in this space") },
    });
  });
});

describe("gateToolCall: a realtime call's handoff", () => {
  const handoff = realtimeHandoffClientNonce("call-1");
  const spoken = callClientNonce("call-1");

  beforeEach(() => {
    plans.length = 0;
  });

  it.each([
    ["Never ask", { neverAsk: true }, "allow"],
    ["an Always allow rule", { rule: "always_allow" as const }, "allow"],
    ["Auto", { auto: true }, "judge"],
  ])("asks a person to delete in %s, which a spoken call leaves as set", async (_, mode, set) => {
    await gate({ tool: "forget_memory", callClientNonce: spoken, ...mode });
    expect(await gate({ tool: "forget_memory", callClientNonce: handoff, ...mode })).toBe(
      "asks the user",
    );
    expect(plans).toEqual([set, "ask"]);
  });

  it.each([
    ["a helper of a handoff run", [handoff]],
    ["the run that reads a handoff helper's result", [null, handoff]],
  ])("asks in Never ask in %s", async (_, delegatedFrom) => {
    await gate({ tool: "forget_memory", neverAsk: true, delegatedFrom: [null, null] });
    expect(
      await gate({ tool: "forget_memory", neverAsk: true, delegatedFrom: delegatedFrom }),
    ).toBe("asks the user");
    expect(plans).toEqual(["allow", "ask"]);
  });

  it.each([
    "create_child_routine",
    "message_bot",
    "handoff_to_bot",
    "message_agent",
    "connect_agent",
    "shell",
    "run_subagent",
    "spawn_bot",
    "schedule_create",
  ])("asks before %s like a run from outside, which a spoken call leaves as set", async (tool) => {
    await gate({ tool, neverAsk: true, callClientNonce: spoken });
    expect(plans.splice(0)).not.toContain("ask");
    await gate({ tool, neverAsk: true, callClientNonce: handoff });
    expect(plans).toEqual(["ask"]);
  });

  it("runs a tool a run from outside may use without a card", async () => {
    await gate({ tool: "web_search", neverAsk: true, callClientNonce: handoff });
    expect(plans).not.toContain("ask");
  });

  it("still refuses a tool a rule blocks", async () => {
    expect(await gate({ tool: "forget_memory", callClientNonce: handoff, rule: "deny" })).toEqual({
      result: { error: expect.stringContaining("is blocked in this space") },
    });
  });
});

describe("gateToolCall: typing into a page after outside content, in Auto", () => {
  const typed = (
    state: { pageUrl?: string; pageUrlUncertain?: boolean },
    actions: Record<string, unknown>[] = [{ kind: "fill", ref: "e2", text: "12 Rua Nova" }],
  ) => {
    const args = { actions };
    const executionId = JSON.stringify(["pi-tool", "main", "call-1"]);
    const request = {
      name: "browser_act",
      args,
      executionId,
      connectorCall: { tool: "browser_act", args, executionId, route: undefined },
      effectRequest: args,
      replayEffectToolName: "browser_act",
      heldForApproval: false,
      settingsChange: false,
      ignoresAllowRules: false,
    } as unknown as ToolRequest;
    const ctx = {
      deps: { prisma: {}, autoReview: {} },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "user" },
      runId: "run-1",
      bot: { id: "bot-1", name: "Helper" },
      thread: { id: "thread-1" },
      context: { signal: new AbortController().signal },
      source: { ownerStartedRun: true },
      tools: { connector: new Map(), connectedPlugins: [] },
      state: {
        ...state,
        tainted: true,
        taintedBeyondOwnComputer: true,
        effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] },
      },
      trust: {
        searchResultUrls: new Set<string>(),
        loadTrustedSites: async () => new Set(["example.com"]),
        loadApprovalRules: async () => [],
        loadAutoReviewPreference: async () => ({ enabled: true, skipApprovals: false }),
      },
    };
    return gateToolCall(ctx as never, request, undefined).catch(() => undefined);
  };

  beforeEach(() => {
    reviewOnly.length = 0;
  });

  it("leaves typing on a site the run was given alone, and judges it once a desktop action may have moved the page", async () => {
    await typed({ pageUrl: "https://shop.example.com/address" });
    await typed({ pageUrl: "https://shop.example.com/address", pageUrlUncertain: true });
    await typed({ pageUrl: "https://forms.example.net/" });
    expect(reviewOnly).toEqual([false, true, true]);
  });

  it("judges typing after a click in the same call, which can leave the page", async () => {
    await typed({ pageUrl: "https://shop.example.com/address" }, [
      { kind: "fill", ref: "e2", text: "12 Rua Nova" },
      { kind: "click", ref: "e3" },
    ]);
    await typed({ pageUrl: "https://shop.example.com/address" }, [
      { kind: "click", ref: "e9" },
      { kind: "fill", ref: "e2", text: "12 Rua Nova" },
    ]);
    expect(reviewOnly).toEqual([false, true]);
  });
});

describe("MCP resume explicit approval", () => {
  beforeEach(() => {
    plans.length = 0;
  });

  it.each([false, true])(
    "requires a person even with an existing allow rule (Auto Review enabled: %s)",
    async (autoEnabled) => {
      const name = "installed__install-1__resume";
      const executionId = JSON.stringify(["pi-tool", "main", "call-resume"]);
      const request: ToolRequest = {
        name: name,
        args: { executionId: "exec-1" },
        executionId,
        connectorCall: {
          tool: name,
          args: { executionId: "exec-1" },
          executionId,
          route: { connectorId: "installed", resourceId: "install-1", toolName: "resume" },
        },
        effectRequest: { executionId: "exec-1" },
        resolvedTool: {
          name,
          description: "Continue a paused action",
          inputSchema: { type: "object" },
          readOnly: true,
          explicitApproval: true,
        },
        catalogRemapped: false,
        nextApprovedTool: undefined,
        approvedEffectKey: undefined,
        replayEffectToolName: name,
        fleetSummary: undefined,
        heldForApproval: false,
        settingsChange: false,
        ignoresAllowRules: false,
        purchase: undefined,
        cardUse: undefined,
        loginUse: undefined,
      };
      const ctx = {
        deps: {
          prisma: {},
          autoReview: autoEnabled ? {} : undefined,
        },
        run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "user" },
        runId: "run-1",
        bot: { id: "bot-1", name: "Helper" },
        thread: { id: "thread-1" },
        context: { signal: new AbortController().signal },
        source: { ownerStartedRun: true },
        tools: { connector: new Map(), connectedPlugins: [] },
        state: {
          tainted: false,
          effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] },
        },
        trust: {
          loadApprovalRules: async () => [
            { effect: "always_allow", matchKind: "tool", matchValue: name },
          ],
          loadAutoReviewPreference: async () => ({
            enabled: autoEnabled,
            skipApprovals: false,
          }),
        },
      };
      await expect(gateToolCall(ctx as never, request, undefined)).rejects.toThrow("asks the user");
      expect(plans).toEqual(["ask"]);
    },
  );
});

it("pauses a scoped batch when action verification is interrupted", async () => {
  const controller = new AbortController();
  const name = "mcp__notes__call";
  const args = { calls: [{ path: "tools.notes.rename" }] };
  const request = {
    name,
    args,
    executionId: "call-1",
    connectorCall: { tool: name, args, executionId: "call-1" },
    resolvedTool: {
      batch: {
        items: "calls",
        action: "path",
        approvalScope: {
          resolve: async () => {
            controller.abort();
            return undefined;
          },
        },
      },
    },
  } as unknown as ToolRequest;
  const approval = { pausePending: false };
  const ctx = { context: { signal: controller.signal }, state: { approval } };
  await expect(gateToolCall(ctx as never, request, undefined)).resolves.toEqual({
    result: approvalPausedToolResult(),
  });
  expect(approval.pausePending).toBe(true);
});
