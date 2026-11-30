import type * as Core from "@rakazo/core";
import type * as Db from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { gateToolCall } from "./run-tool-gate.js";
import type { ToolRequest } from "./run-tool-request.js";

const plans = vi.hoisted(() => [] as string[]);
const reviewOnly = vi.hoisted(() => [] as (boolean | undefined)[]);
const recordEffectMock = vi.hoisted(() =>
  vi.fn(async () => {
    throw new Error("asks the user");
  }),
);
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
  recordEffect: recordEffectMock,
}));
vi.mock("../lifecycle/run-lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  renewRunLease: vi.fn(async () => true),
}));
vi.mock("../assembly/run-context.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  persistTurnCheckpoint: vi.fn(async () => {}),
}));

const loginUse = {
  kind: "login" as const,
  login: "work",
  site: "https://login.example.test",
  title: "login.example.test",
  fields: ["Password"],
  savedAt: "2026-09-01T00:00:01.000Z",
};

function gate(options: {
  trigger?: string;
  neverAsk?: boolean;
  rule?: "always_allow" | "deny";
  asks?: boolean;
}) {
  const args = { actions: [{ kind: "fill_secret", ref: "e1", secret: "work", field: "Password" }] };
  const executionId = JSON.stringify(["pi-tool", "main", "call-1"]);
  const request: ToolRequest = {
    name: "browser_act",
    args,
    executionId,
    connectorCall: { tool: "browser_act", args, executionId, route: undefined },
    effectRequest: args,
    resolvedTool: undefined,
    catalogRemapped: false,
    nextApprovedTool: undefined,
    approvedEffectKey: undefined,
    replayEffectToolName: "browser_act",
    fleetSummary: undefined,
    heldForApproval: false,
    settingsChange: false,
    ignoresAllowRules: false,
    requiresOwnerApproval: false,
    purchase: undefined,
    cardUse: undefined,
    loginUse: options.asks === false ? undefined : loginUse,
  };
  const ctx = {
    deps: { prisma: {} },
    run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: options.trigger ?? "user" },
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
      loadApprovalRules: async () =>
        options.rule
          ? [{ effect: options.rule, matchKind: "tool", matchValue: "browser_act" }]
          : [],
      loadAutoReviewPreference: async () => ({
        enabled: false,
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
      requiresOwnerApproval: false,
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

describe("gateToolCall: bot management held for the owner", () => {
  beforeEach(() => {
    plans.length = 0;
  });

  function fleetGate(
    pref: { enabled: boolean; skipApprovals: boolean },
    options: {
      approvedReplay?: boolean;
      rule?: "always_allow" | "deny";
    } = {},
  ) {
    const args = { bot_id: "child-1" };
    const executionId = JSON.stringify(["pi-tool", "main", "call-1"]);
    const request: ToolRequest = {
      name: "list_fleet",
      args,
      executionId,
      connectorCall: { tool: "list_fleet", args, executionId, route: undefined },
      effectRequest: args,
      resolvedTool: undefined,
      catalogRemapped: false,
      nextApprovedTool: options.approvedReplay ? "list_fleet" : undefined,
      approvedEffectKey: options.approvedReplay ? "run-1:list_fleet:approved" : undefined,
      replayEffectToolName: "list_fleet",
      fleetSummary: undefined,
      heldForApproval: true,
      settingsChange: false,
      ignoresAllowRules: true,
      requiresOwnerApproval: true,
      purchase: undefined,
      cardUse: undefined,
      loginUse: undefined,
    };
    const ctx = {
      deps: { prisma: {}, autoReview: {} },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "bot_message" },
      runId: "run-1",
      bot: { id: "bot-1", name: "Helper" },
      thread: { id: "thread-1" },
      context: { signal: new AbortController().signal },
      source: { ownerStartedRun: false },
      tools: { connector: new Map(), connectedPlugins: [] },
      state: {
        tainted: true,
        effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] },
      },
      trust: {
        loadApprovalRules: async () => [
          {
            effect: options.rule ?? "always_allow",
            matchKind: "tool",
            matchValue: "list_fleet",
          },
        ],
        loadAutoReviewPreference: async () => pref,
      },
    };
    return gateToolCall(ctx as never, request, undefined).then(
      (outcome) => outcome,
      (error: Error) => error.message,
    );
  }

  it("asks in Ask and Auto without Auto Review and denies fresh calls in Never ask", async () => {
    for (const pref of [
      { enabled: false, skipApprovals: false },
      { enabled: true, skipApprovals: false },
      { enabled: false, skipApprovals: true },
    ]) {
      await fleetGate(pref);
    }
    expect(plans).toEqual(["ask", "ask", "deny"]);
  });

  it("lets an already-approved replay reach its persisted effect even if the space switched to Never ask", async () => {
    const neverAsk = { enabled: false, skipApprovals: true };
    // recordEffect mock throws "asks the user", confirming the gate reached effect claim instead of denying early.
    expect(await fleetGate(neverAsk, { approvedReplay: true })).toBe("asks the user");
    expect(plans).toEqual(["allow"]);
  });

  it("still blocks an already-approved replay when a deny rule matches under Never ask", async () => {
    const neverAsk = { enabled: false, skipApprovals: true };
    expect(await fleetGate(neverAsk, { approvedReplay: true, rule: "deny" })).toEqual({
      result: { error: expect.stringContaining("is blocked in this space") },
    });
    expect(plans).toEqual(["deny"]);
  });

  it("hides Always allow on an owner-only archive_bot card in Auto", async () => {
    const executionId = JSON.stringify(["pi-tool", "main", "call-archive"]);
    const pausedBlocks: unknown[][] = [];
    recordEffectMock.mockResolvedValueOnce({
      duplicate: false,
      effect: { id: "effect-archive-1", status: "intended" },
    } as never);
    const request: ToolRequest = {
      name: "archive_bot",
      args: { bot_id: "bot-2" },
      executionId,
      connectorCall: {
        tool: "archive_bot",
        args: { bot_id: "bot-2" },
        executionId,
        route: undefined,
      },
      effectRequest: { bot_id: "bot-2" },
      resolvedTool: undefined,
      catalogRemapped: false,
      nextApprovedTool: undefined,
      approvedEffectKey: undefined,
      replayEffectToolName: "archive_bot",
      fleetSummary: undefined,
      heldForApproval: true,
      settingsChange: false,
      ignoresAllowRules: true,
      requiresOwnerApproval: true,
      purchase: undefined,
      cardUse: undefined,
      loginUse: undefined,
    };
    const ctx = {
      deps: {
        prisma: { externalEffect: { findMany: vi.fn(async () => []) } },
        autoReview: {},
        events: {
          pauseRunForInput: vi.fn(async (input: { blocks: unknown[] }) => {
            pausedBlocks.push(input.blocks);
            return null;
          }),
        },
      },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "bot_message" },
      runId: "run-1",
      attempt: { id: "attempt-1" },
      workerId: "worker-1",
      fence: 1,
      bot: { id: "bot-1", name: "Helper" },
      thread: { id: "thread-1" },
      replyMode: "silent",
      secrets: [],
      computer: { checkpoint: { flush: vi.fn(async () => {}) } },
      settleRunningHelpers: vi.fn(async () => {}),
      context: { signal: new AbortController().signal },
      source: { ownerStartedRun: false },
      tools: { connector: new Map(), connectedPlugins: [] },
      state: {
        tainted: true,
        approval: { request: undefined },
        effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] },
      },
      trust: {
        loadApprovalRules: async () => [],
        loadAutoReviewPreference: async () => ({ enabled: true, skipApprovals: false }),
      },
    };
    await expect(gateToolCall(ctx as never, request, undefined)).rejects.toThrow(
      "Could not pause this run for approval",
    );
    expect(pausedBlocks).toHaveLength(1);
    const card = pausedBlocks[0]?.[0] as {
      actions?: Array<{ id?: string; label?: string }>;
    };
    expect(card.actions?.some((action) => action.id === "always")).toBe(false);
    expect(card.actions?.some((action) => action.id === "allow")).toBe(true);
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
        requiresOwnerApproval: false,
        purchase: undefined,
        cardUse: undefined,
        loginUse: undefined,
      };
      const ctx = {
        deps: { prisma: {}, autoReview: autoEnabled ? {} : undefined },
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
