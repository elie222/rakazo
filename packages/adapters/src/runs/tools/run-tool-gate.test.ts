import type * as Core from "@rakazo/core";
import { locationSecrets } from "@rakazo/core";
import { approvalEffectKey } from "@rakazo/core/node/approval-effect-key";
import type * as Db from "@rakazo/db";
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

it.each([
  [undefined, "allow"],
  [[], "allow"],
  [["query"], "ask"],
])(
  "lets a trusted MCP read run, but asks when it attaches a computer file (attached: %s)",
  async (attached, plan) => {
    plans.length = 0;
    const name = "mcp__docs__search";
    // Any argument asks by itself, so the file has to count without one.
    const args = {};
    const executionId = JSON.stringify(["pi-tool", "main", "call-search"]);
    const route = {
      connectorId: "mcp",
      resourceId: "server-1",
      toolName: "search",
      fileArguments: ["query"],
    };
    const request = {
      name,
      args,
      executionId,
      connectorCall: { tool: name, args, executionId, route, fileArguments: attached },
      replayEffectToolName: name,
      effectRequest: args,
      resolvedTool: {
        name,
        description: "Search",
        inputSchema: { type: "object" },
        readOnly: true,
      },
    } as unknown as ToolRequest;
    const ctx = {
      deps: { prisma: {} },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "user" },
      runId: "run-1",
      bot: { id: "bot-1", name: "Helper" },
      thread: { id: "thread-1" },
      context: { signal: new AbortController().signal },
      source: { ownerStartedRun: true },
      tools: { connector: new Map(), connectedPlugins: [] },
      state: {
        tainted: false,
        earlierAttempt: Promise.resolve(false),
        effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] },
      },
      trust: {
        loadApprovalRules: async () => [],
        receivedOutsideMessage: async () => false,
        loadTrustedConnectors: async () => new Set(["mcp:server-1"]),
        loadAutoReviewPreference: async () => ({ enabled: false, skipApprovals: false }),
      },
    };
    vi.mocked(recordEffect).mockClear();
    await gateToolCall(ctx as never, request, undefined).catch(() => undefined);
    expect(plans).toEqual([plan]);
    // The approval is stored under the call with its list, so other files never match it.
    expect(vi.mocked(recordEffect).mock.calls[0]?.[3]).toBe(
      approvalEffectKey("run-1", name, attached ? { rakazo_file_arguments: attached } : {}),
    );
  },
);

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
  function gateWrite(path: string, options: { rule?: "always_allow"; neverAsk?: boolean } = {}) {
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
