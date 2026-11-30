import { describe, expect, it, vi } from "vitest";
import { gateToolCall } from "./run-tool-gate.js";
import type { ToolRequest } from "./run-tool-request.js";

const notified = vi.hoisted(() => [] as { body: string }[]);
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recordAuditEvent: vi.fn(async () => {}),
}));
vi.mock("../lifecycle/run-effects.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recordEffect: vi.fn(async () => ({
    duplicate: false,
    effect: { id: "effect-1", status: "intended" },
  })),
}));
vi.mock("../assembly/run-context.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  persistTurnCheckpoint: vi.fn(async () => {}),
  pauseForApproval: vi.fn(() => ({ result: "paused" })),
}));
vi.mock("../lifecycle/run-lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  renewRunLease: vi.fn(async () => true),
  enqueueSteeringContinuation: vi.fn(async () => {}),
}));
vi.mock("../../messaging/bot-messages.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  reportBotMessageWait: vi.fn(async () => {}),
}));
vi.mock("../lifecycle/run-notifications.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  notifyRun: vi.fn(async (_deps: unknown, _run: unknown, note: { body: string }) => {
    notified.push(note);
  }),
}));
vi.mock("../../secrets/run-secrets-expiry.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  scheduleRunSecretsExpiry: vi.fn(() => async () => {}),
}));

describe("gateToolCall: the approval card of a connector's tool", () => {
  it("names the connector on the card and in the alert", async () => {
    const name = "mcp__integration-1a2b3c4d__search_tickets";
    const executionId = JSON.stringify(["pi-tool", "main", "call-1"]);
    const tool = {
      name,
      description: "Search",
      inputSchema: { type: "object" },
      readOnly: false,
      serverName: "Acme",
      route: { connectorId: "mcp", resourceId: "server-1", toolName: "search_tickets" },
    };
    const request = {
      name,
      args: {},
      executionId,
      connectorCall: { tool: name, args: {}, executionId, route: undefined },
      effectRequest: {},
      resolvedTool: tool,
      replayEffectToolName: name,
      heldForApproval: false,
      settingsChange: false,
      ignoresAllowRules: false,
    } as unknown as ToolRequest;
    const blocks: { text?: string }[] = [];
    const ctx = {
      deps: {
        prisma: { attempt: { count: async () => 1 }, externalEffect: { findMany: async () => [] } },
        jobs: {},
        events: {
          pauseRunForInput: async (input: { blocks: { text?: string }[] }) => {
            blocks.push(...input.blocks);
            return { continuationRunId: "run-2" };
          },
        },
      },
      run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "user" },
      runId: "run-1",
      secrets: [],
      bot: { id: "bot-1", name: "Helper" },
      thread: { id: "thread-1" },
      attempt: { id: "attempt-1" },
      computer: { checkpoint: { flush: async () => {} } },
      settleRunningHelpers: async () => {},
      context: { signal: new AbortController().signal },
      source: { ownerStartedRun: true },
      tools: { connector: new Map(), connectedPlugins: [] },
      state: {
        tainted: false,
        approval: {},
        effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] },
      },
      trust: {
        receivedOutsideMessage: async () => false,
        loadTrustedConnectors: async () => new Set<string>(),
        loadApprovalRules: async () => [],
        loadAutoReviewPreference: async () => ({ enabled: false, skipApprovals: false }),
      },
    };
    await gateToolCall(ctx as never, request, undefined);
    expect(blocks[0]?.text).toBe("Allow Acme: search tickets?");
    expect(notified[0]?.body).toBe("Acme: search tickets");
  });
});
