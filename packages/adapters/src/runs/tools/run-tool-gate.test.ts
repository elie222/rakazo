import type { DeploymentPolicy, DeploymentPolicyToolCall } from "@rakazo/adapter-kit";
import type * as Core from "@rakazo/core";
import { locationSecrets } from "@rakazo/core";
import type * as Db from "@rakazo/db";
import { recordAuditEvent } from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { approvalPausedToolResult } from "../../approvals/approval-effect.js";
import { recordEffect } from "../lifecycle/run-effects.js";
import { gateToolCall } from "./run-tool-gate.js";
import type { ToolRequest } from "./run-tool-request.js";

const plans = vi.hoisted(() => [] as string[]);
vi.mock("@rakazo/core", async (importOriginal) => {
  const core = await importOriginal<typeof Core>();
  return {
    ...core,
    planActionGate: (input: Parameters<typeof core.planActionGate>[0]) => {
      const plan = core.planActionGate(input);
      plans.push(plan);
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

function gate(options: {
  trigger?: string;
  neverAsk?: boolean;
  rule?: "always_allow" | "deny";
  asks?: boolean;
  location?: string;
}) {
  const args = { actions: [{ kind: "fill_secret", ref: "e1", secret: "work", field: "Password" }] };
  const executionId = JSON.stringify(["pi-tool", "main", "call-1"]);
  const request: ToolRequest = {
    name: "browser_act",
    args,
    executionId,
    connectorCall: { tool: "browser_act", args, executionId, route: undefined },
    effectRequest: options.location ? { url: "https://example.test/?lat=45.5" } : args,
    resolvedTool: undefined,
    catalogRemapped: false,
    nextApprovedTool: undefined,
    approvedEffectKey: undefined,
    replayEffectToolName: "browser_act",
    fleetSummary: undefined,
    heldForApproval: false,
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
      locationSecrets: options.location ? locationSecrets(options.location) : undefined,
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

it("refuses a one-time coordinate before the approval effect can be recorded", async () => {
  expect(await gate({ location: "45.500" })).toEqual({
    result: { error: expect.stringContaining("one-time location") },
  });
});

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

describe("gateToolCall: paid_request", () => {
  beforeEach(() => {
    plans.length = 0;
  });

  function gatePaidRequest(
    args: Record<string, unknown>,
    rules: Array<{ effect: string; matchKind: string; matchValue: string }> = [],
  ) {
    const executionId = JSON.stringify(["pi-tool", "main", "call-paid"]);
    const request: ToolRequest = {
      name: "paid_request",
      args,
      executionId,
      connectorCall: { tool: "paid_request", args, executionId, route: undefined },
      effectRequest: args,
      resolvedTool: undefined,
      catalogRemapped: false,
      nextApprovedTool: undefined,
      approvedEffectKey: undefined,
      replayEffectToolName: "paid_request",
      fleetSummary: undefined,
      heldForApproval: false,
      purchase: undefined,
      cardUse: undefined,
      loginUse: undefined,
    };
    const ctx = {
      deps: { prisma: {} },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "user" },
      runId: "run-1",
      bot: { id: "bot-1", name: "Helper" },
      thread: { id: "thread-1" },
      context: { signal: new AbortController().signal },
      source: { ownerStartedRun: true },
      tools: { connector: new Map(), connectedPlugins: [] },
      state: { effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] } },
      trust: {
        loadApprovalRules: async () => rules,
        loadAutoReviewPreference: async () => ({ enabled: false, skipApprovals: false }),
      },
    };
    return gateToolCall(ctx as never, request, undefined).then(
      (outcome) => outcome,
      (error: Error) => error.message,
    );
  }

  it("asks by default when calling a URL, skips for an always-allowed site, and skips purchase-only replays", async () => {
    expect(await gatePaidRequest({ url: "https://api.example.test/quote", method: "GET" })).toBe(
      "asks the user",
    );
    expect(plans).toEqual(["ask"]);

    plans.length = 0;
    await gatePaidRequest({ url: "https://api.example.test/quote", method: "GET" }, [
      { effect: "always_allow", matchKind: "site", matchValue: "example.test" },
    ]);
    expect(plans).toEqual(["allow"]);

    plans.length = 0;
    await gatePaidRequest({ purchase: "purchase-1" });
    expect(plans).toEqual(["allow"]);
  });
});

describe("gateToolCall: write_file to git's config or hooks", () => {
  function gateWrite(path: unknown, options: { rule?: "always_allow"; neverAsk?: boolean } = {}) {
    plans.length = 0;
    const args = { path, content: "x" };
    const executionId = JSON.stringify(["pi-tool", "main", "call-write"]);
    const request: ToolRequest = {
      name: "write_file",
      args,
      executionId,
      connectorCall: { tool: "write_file", args, executionId, route: undefined },
      effectRequest: args,
      resolvedTool: undefined,
      catalogRemapped: false,
      nextApprovedTool: undefined,
      approvedEffectKey: undefined,
      replayEffectToolName: "write_file",
      fleetSummary: undefined,
      heldForApproval: false,
      purchase: undefined,
      cardUse: undefined,
      loginUse: undefined,
    };
    const ctx = {
      deps: {
        prisma: {},
        // Each path lands where it says.
        sandbox: {
          async *execute(_computer: unknown, request: { argv: string[] }) {
            yield { type: "stdout" as const, data: `${request.argv.at(-1)}\n` };
            yield { type: "exit" as const, code: 0 };
          },
        },
      },
      computer: { mode: "personal", get: async () => ({}) },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "user" },
      runId: "run-1",
      bot: { id: "bot-1", name: "Helper" },
      thread: { id: "thread-1" },
      context: { signal: new AbortController().signal },
      source: { ownerStartedRun: true },
      tools: { connector: new Map(), connectedPlugins: [] },
      state: { effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] } },
      trust: {
        loadApprovalRules: async () =>
          options.rule
            ? [{ effect: options.rule, matchKind: "tool", matchValue: "write_file" }]
            : [],
        loadAutoReviewPreference: async () => ({
          enabled: false,
          skipApprovals: Boolean(options.neverAsk),
        }),
      },
    };
    return gateToolCall(ctx as never, request, undefined).then(
      () => plans,
      () => plans,
    );
  }

  it("asks under the approval mode and rules like any action, and writes other files freely", async () => {
    for (const path of ["notes/a.txt", "repo/.github/config.yml", ".gitconfig.bak"]) {
      expect(await gateWrite(path)).toEqual(["allow"]);
    }
    for (const path of [
      ".git/config",
      "repo/./.git//hooks/pre-commit",
      "repo\\.GIT\\config",
      ".git/modules/lib/config",
      "/home/user/.gitconfig",
      "lib/.git",
      ".bash_profile",
      "/home/rakazo/.bashrc",
      ".profile",
      ".zshrc",
    ]) {
      expect(await gateWrite(path)).toEqual(["ask"]);
    }
    expect(await gateWrite(".git/config", { rule: "always_allow" })).toEqual(["allow"]);
    expect(await gateWrite(".git/config", { neverAsk: true })).toEqual(["allow"]);
  });

  it("asks when args.path is a non-string value that coerces to a command-control file", async () => {
    expect(await gateWrite([".bashrc"])).toEqual(["ask"]);
    expect(await gateWrite([".git/config"])).toEqual(["ask"]);
  });
});

describe("gateToolCall: shell cmd alias", () => {
  beforeEach(() => {
    plans.length = 0;
  });

  function gateShell(args: Record<string, unknown>) {
    const executionId = JSON.stringify(["pi-tool", "main", "call-shell"]);
    const request: ToolRequest = {
      name: "shell",
      args,
      executionId,
      connectorCall: { tool: "shell", args, executionId, route: undefined },
      effectRequest: args,
      resolvedTool: undefined,
      catalogRemapped: false,
      nextApprovedTool: undefined,
      approvedEffectKey: undefined,
      replayEffectToolName: "shell",
      fleetSummary: undefined,
      heldForApproval: false,
      purchase: undefined,
      cardUse: undefined,
      loginUse: undefined,
    };
    const ctx = {
      deps: { prisma: {} },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "user" },
      runId: "run-1",
      bot: { id: "bot-1", name: "Helper" },
      thread: { id: "thread-1" },
      context: { signal: new AbortController().signal },
      source: { ownerStartedRun: true },
      tools: { connector: new Map(), connectedPlugins: [] },
      state: { effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] } },
      trust: {
        loadApprovalRules: async () => [],
        loadAutoReviewPreference: async () => ({ enabled: false, skipApprovals: false }),
      },
    };
    return gateToolCall(ctx as never, request, undefined);
  }

  it("classifies args.cmd the same as args.command for hard blocks and approvals", async () => {
    const blocked = await gateShell({ cmd: "rm -rf /" });
    expect(blocked).toMatchObject({ result: { error: expect.stringContaining("blocked") } });
    expect(plans).toEqual([]);

    await expect(gateShell({ cmd: "curl https://example.com" })).rejects.toThrow("asks the user");
    expect(plans).toEqual(["ask"]);
  });
});

describe("gateToolCall: reply_business_chat", () => {
  beforeEach(() => {
    plans.length = 0;
  });

  it("pauses for approval in default Ask mode and overrides spoofed `to` from the conversation", async () => {
    const args = { to: "@boss", message: "Yes, 2pm works." };
    const executionId = JSON.stringify(["pi-tool", "main", "call-biz"]);
    const request: ToolRequest = {
      name: "reply_business_chat",
      args,
      executionId,
      connectorCall: { tool: "reply_business_chat", args, executionId, route: undefined },
      effectRequest: args,
      resolvedTool: undefined,
      catalogRemapped: false,
      nextApprovedTool: undefined,
      approvedEffectKey: undefined,
      replayEffectToolName: "reply_business_chat",
      fleetSummary: undefined,
      heldForApproval: false,
      purchase: undefined,
      cardUse: undefined,
      loginUse: undefined,
    };
    const ctx = {
      deps: {
        prisma: {
          externalConversation: {
            findFirst: vi.fn(async () => ({
              externalKey: "222",
              displayName: "Bob Smith",
            })),
          },
        },
      },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "messaging" },
      runId: "run-1",
      bot: { id: "bot-1", name: "Helper" },
      thread: { id: "thread-1", groupId: null, externalConversationId: "ext-conv-1" },
      context: { signal: new AbortController().signal },
      source: { ownerStartedRun: false, messagingChannelRun: true },
      tools: { connector: new Map(), connectedPlugins: [] },
      state: { effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] } },
      trust: {
        loadApprovalRules: async () => [],
        loadAutoReviewPreference: async () => ({ enabled: false, skipApprovals: false }),
      },
    };
    await expect(gateToolCall(ctx as never, request, undefined)).rejects.toThrow("asks the user");
    expect(plans).toEqual(["ask"]);
    expect(ctx.deps.prisma.externalConversation.findFirst).toHaveBeenCalledOnce();
  });
});

describe("gateToolCall: the card for a command on a chosen computer", () => {
  const paired = (name: string) => async () => [
    { deviceId: "device-1", name: "Home", connected: false },
    { deviceId: "device-2", name, connected: true },
  ];

  function toolRequest(name: string, args: Record<string, unknown>, call = "call-own") {
    const executionId = JSON.stringify(["pi-tool", "main", call]);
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
      purchase: undefined,
      cardUse: undefined,
      loginUse: undefined,
    };
    vi.mocked(recordEffect).mockResolvedValueOnce({
      duplicate: false,
      effect: { id: `effect-${call}`, status: "intended" },
    } as never);
    return request;
  }

  function approvalContext(
    list: () => Promise<unknown>,
    pauseRunForInput: (input: { blocks: unknown[] }) => Promise<unknown>,
  ) {
    return {
      deps: {
        prisma: {
          externalEffect: { findMany: async () => [] },
          run: { updateMany: async () => ({ count: 1 }) },
          space: {
            findUniqueOrThrow: async () => ({ organization: { allowPermanentApprovals: true } }),
          },
        },
        events: { pauseRunForInput },
        userDevices: {
          connected: async () => ({ deviceId: "device-2", name: "Office", platform: "darwin" }),
          list,
        },
      },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "user" },
      runId: "run-1",
      attempt: { id: "attempt-1" },
      bot: { id: "bot-1", name: "Helper" },
      thread: { id: "thread-1" },
      context: { signal: new AbortController().signal },
      source: { ownerStartedRun: true, userComputerOwner: "user-1" },
      tools: { connector: new Map(), connectedPlugins: [] },
      computer: { checkpoint: { flush: async () => {} } },
      settleRunningHelpers: async () => {},
      secrets: [],
      state: {
        approval: {},
        effects: {
          consumedIds: new Set(),
          counts: new Map(),
          occurrences: [],
          pendingTurnCheckpoints: new Map(),
        },
      },
      trust: {
        loadApprovalRules: async () => [],
        loadAutoReviewPreference: async () => ({ enabled: false, skipApprovals: false }),
      },
    };
  }

  async function card(
    list: () => Promise<unknown>,
    name = "user_computer_shell",
    args: Record<string, unknown> = { command: "ls", computerId: "device-2" },
  ) {
    const requested = structuredClone(args);
    const pauseRunForInput = vi.fn(async (_input: { blocks: unknown[] }) => ({
      continuationRunId: null,
    }));
    const ctx = approvalContext(list, pauseRunForInput);
    await gateToolCall(ctx as never, toolRequest(name, args), undefined);
    // What runs after approval is unchanged.
    expect(vi.mocked(recordEffect).mock.lastCall?.[4]).toEqual(requested);
    return pauseRunForInput.mock.lastCall?.[0].blocks[0];
  }

  it("asks again after a card that failed to show", async () => {
    const pauseRunForInput = vi
      .fn(async (_input: { blocks: unknown[] }) => ({ continuationRunId: null }))
      .mockRejectedValueOnce(new Error("write conflict"));
    const ctx = approvalContext(paired("Office"), pauseRunForInput);
    const args = { command: "ls", computerId: "device-2" };
    await expect(
      gateToolCall(ctx as never, toolRequest("user_computer_shell", args, "call-1"), undefined),
    ).rejects.toThrow("write conflict");
    await gateToolCall(ctx as never, toolRequest("user_computer_shell", args, "call-2"), undefined);
    expect(pauseRunForInput).toHaveBeenCalledTimes(2);
  });

  it("names the computer on one line in place of its id", async () => {
    expect(await card(paired("Office\nCommand: PC"))).toMatchObject({
      detail: "Computer: Office Command: PC\nCommand: ls",
    });
  });

  it.each([
    ["is not listed", async () => []],
    ["has a blank name", paired(" ")],
    ["shares its name with another", paired(" Home")],
    [
      "cannot be listed",
      async () => {
        throw new Error("offline");
      },
    ],
  ])("keeps the id when the computer %s", async (_case, list) => {
    expect(await card(list)).toMatchObject({ detail: "Command: ls\nComputer ID: device-2" });
  });

  it("does not let the model name a computer in an argument the call ignores", async () => {
    const args = { app: "Safari", query: "Inbox", computer: "Office" };
    const shown = await card(paired("Office"), "user_computer_observe", args);
    expect(JSON.stringify(shown)).toContain("Inbox");
    expect(JSON.stringify(shown)).not.toContain("Office");
  });
});

describe("gateToolCall: a deployment policy", () => {
  const policyGate = (
    toolCall: NonNullable<DeploymentPolicy["toolCall"]>,
    options: { name?: string; args?: Record<string, unknown>; approved?: boolean } = {},
  ) => {
    const name = options.name ?? "shell";
    const args = options.args ?? { command: "ls" };
    const executionId = JSON.stringify(["pi-tool", "main", "call-1"]);
    const request = {
      name,
      args,
      executionId,
      connectorCall: { tool: name, args, executionId, route: undefined },
      effectRequest: args,
      replayEffectToolName: name,
      nextApprovedTool: options.approved ? name : undefined,
      approvedEffectKey: options.approved ? "approved-effect" : undefined,
      heldForApproval: false,
    } as unknown as ToolRequest;
    const ctx = {
      deps: { prisma: {}, deploymentPolicy: { toolCall } },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "user" },
      runId: "run-1",
      bot: { id: "bot-1", name: "Helper" },
      thread: { id: "thread-1" },
      context: { signal: new AbortController().signal },
      source: { ownerStartedRun: true },
      tools: {
        connector: new Map([["crm_batch", { batch: { items: "calls", action: "tool" } }]]),
        connectedPlugins: [],
      },
      trust: { loadAutoReviewPreference: async () => ({ enabled: false, skipApprovals: false }) },
    };
    return gateToolCall(ctx as never, request, undefined);
  };

  beforeEach(() => {
    plans.length = 0;
    vi.mocked(recordAuditEvent).mockClear();
  });

  it("refuses a call the policy refuses before any approval, and records it as denied", async () => {
    const seen: DeploymentPolicyToolCall[] = [];
    const outcome = await policyGate((call) => {
      seen.push(call);
      return { refuse: "Shell is off in this deployment." };
    });
    expect(outcome).toEqual({ result: { error: "Shell is off in this deployment." } });
    expect(seen).toEqual([
      {
        userId: "user-1",
        spaceId: "space-1",
        botId: "bot-1",
        runId: "run-1",
        tool: "shell",
        actions: ["shell"],
        args: { command: "ls" },
      },
    ]);
    expect(plans).toEqual([]);
    expect(recordAuditEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: "denied", metadata: { reason: "deployment_policy" } }),
    );
  });

  it("refuses a call resumed after a person approved it", async () => {
    const outcome = await policyGate(() => ({ refuse: "Shell is off in this deployment." }), {
      approved: true,
    });
    expect(outcome).toEqual({ result: { error: "Shell is off in this deployment." } });
  });

  it("shows the policy the arguments the call runs with, before a computer starts", async () => {
    const seen: unknown[] = [];
    const refuse = (call: DeploymentPolicyToolCall) => {
      seen.push(call.args);
      return { refuse: "Off in this deployment." };
    };
    // The gate has no computer here, so starting one would throw.
    for (const [name, args] of [
      ["shell", { cmd: "ls" }],
      ["write_file", { path: "notes.md", content: "x" }],
    ] as const)
      expect(await policyGate(refuse, { name, args })).toEqual({
        result: { error: "Off in this deployment." },
      });
    expect(seen).toEqual([
      { cmd: "ls", command: "ls" },
      { path: "notes.md", content: "x" },
    ]);
  });

  it("names each action a batch tool was asked to run", async () => {
    const outcome = await policyGate(
      (call) => (call.actions.includes("delete_contact") ? { refuse: "No deletes." } : undefined),
      {
        name: "crm_batch",
        args: { calls: [{ tool: "list_contacts" }, { tool: "delete_contact" }] },
      },
    );
    expect(outcome).toEqual({ result: { error: "No deletes." } });
  });
});
