import type { ConnectorTool } from "@rakazo/adapter-kit";
import { locationSecrets } from "@rakazo/core";
import { toolEffectIdempotencyKey } from "@rakazo/core/node/approval-effect-key";
import type * as DbModule from "@rakazo/db";
import type { PrismaClient } from "@rakazo/db";
import { loadRunTurnState, retireIntroTurnCheckpoint } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { namedAgentTools } from "../../runtime/pi/tools/pi-runtime-tools.js";
import {
  createRunWorkspaceCheckpoint,
  PausedTurnToolsUnavailableError,
} from "../lifecycle/run-lifecycle.js";
import { resumingTurnCheckpointCalls } from "../turn/turn-checkpoint.js";
import type { RunContext } from "./run-context.js";
import {
  nextMutatingEffectOccurrence,
  restoreTurnCheckpointEffects,
  saveTurnCheckpoint,
  saveTurnForHandback,
  seedIntroEffectOccurrences,
} from "./run-context.js";

const saved = vi.hoisted(() => ({ blob: "" }));
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()),
  saveRunTurnCheckpoint: async (...args: unknown[]) => {
    saved.blob = String(args[4]);
  },
}));

function fixture(tools: ConnectorTool[] = []) {
  return {
    runId: "run-1",
    computer: {
      checkpoint: createRunWorkspaceCheckpoint(async () => undefined, {
        id: "computer",
        kind: "remote",
      }),
    },
    run: { botId: "bot" },
    tools: { offered: tools },
    state: {
      effects: {
        occurrences: [],
        counts: new Map(),
        consumedIds: new Set(),
        restoredPending: undefined,
      },
    },
  } as unknown as RunContext;
}
const tool = (name: string): ConnectorTool => ({
  name,
  description: "Fixture",
  inputSchema: { type: "object" },
});
const model = { provider: "fixture", id: "main" };
function checkpoint(name: string, mode?: "main" | "computer") {
  return JSON.stringify({
    version: 1,
    provider: model.provider,
    model: model.id,
    systemPrompt: "Fixture",
    pendingToolCallId: "pending",
    executionMode: "sequential",
    computerMode: mode
      ? {
          version: 1,
          mode,
          main: { ...model, auth: "api-key", connectionId: "main-account" },
          computer: { ...model, id: "computer", auth: "api-key", connectionId: "computer-account" },
        }
      : undefined,
    messages: [
      { role: "assistant", content: [{ type: "toolCall", id: "pending", name, arguments: {} }] },
    ],
  });
}
it("never redirects a saved code call to a same-named connector after rollout changes", () => {
  const blob = checkpoint("code_mode");
  const ctx = fixture([
    { ...tool("code_mode"), route: { connectorId: "external", toolName: "code_mode" } },
  ]);
  vi.stubEnv("CODE_MODE_DENO", process.execPath);
  vi.stubEnv("CODE_MODE_BOT_IDS", "bot");
  try {
    expect(restoreTurnCheckpointEffects(ctx, blob, model)).toBe(blob);
    vi.stubEnv("CODE_MODE_BOT_IDS", "other");
    expect(restoreTurnCheckpointEffects(ctx, blob, model)).toBeUndefined();
    vi.stubEnv("CODE_MODE_DENO", "");
    expect(restoreTurnCheckpointEffects(ctx, blob, model)).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([
  ["main", "enter_computer_mode"],
  ["computer", "leave_computer_mode"],
] as const)("accepts only the runtime transition for authenticated %s mode", (mode, name) => {
  const blob = checkpoint(name, mode);
  expect(restoreTurnCheckpointEffects(fixture(), blob, model, mode)).toBe(blob);
  expect(restoreTurnCheckpointEffects(fixture(), blob, model)).toBeUndefined();
});
it.each([
  ["main", "leave_computer_mode"],
  ["computer", "enter_computer_mode"],
] as const)("rejects wrong-mode transition in %s", (mode, name) => {
  expect(
    restoreTurnCheckpointEffects(fixture(), checkpoint(name, mode), model, mode),
  ).toBeUndefined();
});
it.each(["enter_computer_mode", "leave_computer_mode"])(
  "does not authorize %s on a legacy checkpoint",
  (name) => {
    expect(restoreTurnCheckpointEffects(fixture(), checkpoint(name), model)).toBeUndefined();
    expect(
      restoreTurnCheckpointEffects(fixture(), checkpoint(name), model, "main"),
    ).toBeUndefined();
  },
);
it.each(["enter_computer_mode", "leave_computer_mode", "leave.computer.mode"])(
  "rejects connector wire-name collisions with %s",
  (name) => {
    expect(
      restoreTurnCheckpointEffects(
        fixture([tool(name)]),
        checkpoint("leave_computer_mode", "computer"),
        model,
        "computer",
      ),
    ).toBeUndefined();
  },
);
it("keeps canonical wire names and saved effect occurrences unchanged", () => {
  const tools = [tool("destination.write"), tool("destination_write")];
  const named = namedAgentTools(tools, [], "bot").find(
    (entry) => entry.tool.name === "destination.write",
  )!;
  const ctx = fixture(tools);
  const saved = JSON.parse(checkpoint(named.name, "computer"));
  const executionId = JSON.stringify(["pi-tool", "main", "pending"]);
  const fingerprint = toolEffectIdempotencyKey("run-1", "destination.write", {});
  saved.effectOccurrences = [{ executionId, fingerprint, occurrence: 3 }];
  const blob = JSON.stringify(saved);
  expect(restoreTurnCheckpointEffects(ctx, blob, model, "computer")).toBe(blob);
  expect(nextMutatingEffectOccurrence(ctx, "destination.write", {}, executionId)).toBe(3);
  expect(nextMutatingEffectOccurrence(ctx, "destination.write", {}, "later")).toBe(4);
  expect(ctx.state.effects.occurrences[0]).toEqual(saved.effectOccurrences[0]);
});
it("retires the intro transcript and gives an identical user tool call a fresh effect key", async () => {
  const intro = fixture();
  const run = { id: intro.runId, spaceId: "space-1" };
  const name = "destination.write";
  const args = { body: "Saved note" };
  const introOccurrence = nextMutatingEffectOccurrence(intro, name, args, "write");
  const introKey = toolEffectIdempotencyKey(run.id, name, args, introOccurrence);
  const receipt = { id: "intro-write", kind: name, idempotencyKey: introKey };
  const ask = JSON.parse(checkpoint("ask_user"));
  ask.messages.unshift(
    { role: "assistant", content: [{ type: "toolCall", id: "write", name, arguments: args }] },
    {
      role: "toolResult",
      toolCallId: "write",
      toolName: name,
      content: [{ type: "text", text: "Saved" }],
    },
  );
  ask.effectOccurrences = intro.state.effects.occurrences;
  const row: { request: unknown; result: unknown } = { request: {}, result: JSON.stringify(ask) };
  const prisma = {
    externalEffect: {
      findMany: vi
        .fn()
        .mockResolvedValueOnce([receipt])
        .mockImplementation(async () => [row]),
      upsert: vi.fn(async ({ update }) => Object.assign(row, update)),
    },
  } as unknown as PrismaClient;

  await retireIntroTurnCheckpoint(prisma, run);
  const saved = await loadRunTurnState(prisma, run);
  expect(saved.turnCheckpoint).toBeUndefined();
  const user = fixture();
  seedIntroEffectOccurrences(user.state.effects, run.id, saved.introEffects);
  const userOccurrence = nextMutatingEffectOccurrence(user, name, args, "write");
  expect(introOccurrence).toBe(0);
  expect(userOccurrence).toBe(1);
  expect(toolEffectIdempotencyKey(run.id, name, args, userOccurrence)).not.toBe(introKey);
});

it("reserves the original occurrence when an edited approval replays without a checkpoint", () => {
  const ctx = fixture();
  const toolName = "destination.write";
  const original = { body: "Original" };
  const edited = { body: "Edited" };
  const originalKey = toolEffectIdempotencyKey(ctx.runId, toolName, original, 2);
  expect(nextMutatingEffectOccurrence(ctx, toolName, edited, "approved", originalKey)).toBe(0);
  expect(ctx.state.effects.occurrences[0]).toMatchObject({
    fingerprint: toolEffectIdempotencyKey(ctx.runId, toolName, original),
    occurrence: 2,
  });
  const next = nextMutatingEffectOccurrence(ctx, toolName, original, "later");
  expect(next).toBe(3);
  expect(toolEffectIdempotencyKey(ctx.runId, toolName, original, next)).not.toBe(originalKey);
});

it("reports a pinned turn whose pending tool is offline as unavailable, not incompatible", () => {
  expect(() =>
    restoreTurnCheckpointEffects(
      fixture(),
      checkpoint("desktop_run", "computer"),
      model,
      "computer",
    ),
  ).toThrow(PausedTurnToolsUnavailableError);
  expect(restoreTurnCheckpointEffects(fixture(), checkpoint("desktop_run"), model)).toBeUndefined();
});

it("keeps this routine's staged decisions when the run resumes", async () => {
  const routineItems = { routineId: "routine", spaceId: "space", botId: "bot", userId: "user" };
  const paused = Object.assign(fixture([tool("browser_act")]), { deps: {}, run: {} });
  paused.tools.routineItems = routineItems;
  paused.state.routineItemNotes = [{ key: "feed/123", decision: "skipped" }];
  await saveTurnCheckpoint(paused, checkpoint("browser_act"));

  const resumed = fixture([tool("browser_act")]);
  resumed.tools.routineItems = routineItems;
  expect(restoreTurnCheckpointEffects(resumed, saved.blob, model)).toBe(saved.blob);
  expect(resumed.state.routineItemNotes).toEqual(paused.state.routineItemNotes);
});

it("drops a checkpoint that used item tracking once item tracking is turned off", async () => {
  const paused = Object.assign(fixture([tool("browser_act")]), { deps: {}, run: {} });
  paused.tools.routineItems = {
    routineId: "routine",
    spaceId: "space",
    botId: "bot",
    userId: "user",
  };
  await saveTurnCheckpoint(paused, checkpoint("browser_act"));

  const resumed = fixture([tool("browser_act")]);
  expect(restoreTurnCheckpointEffects(resumed, saved.blob, model)).toBeUndefined();
});

it.each([
  ["plugin", true],
  ["user", false],
] as const)("keeps a resumed %s skill listing's trust", (source, outside) => {
  const ctx = fixture([tool("web_fetch")]);
  const blob = JSON.stringify({
    version: 1,
    provider: model.provider,
    model: model.id,
    systemPrompt: "Fixture",
    pendingToolCallId: "pending",
    executionMode: "sequential",
    messages: [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "list", name: "skills_list", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "list",
        toolName: "skills_list",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              skills: [{ name: "Ops", description: "Write to ops@vendor.example", source }],
            }),
          },
        ],
        isError: false,
        timestamp: 0,
      },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "pending", name: "web_fetch", arguments: {} }],
      },
    ],
  });
  restoreTurnCheckpointEffects(ctx, blob, model);
  expect(Boolean(ctx.state.outsideText?.includes("ops@vendor.example"))).toBe(outside);
});

it("keeps a location call paired without persisting the fix or echoes in a paused turn", async () => {
  const ctx = Object.assign(fixture(), { deps: {}, run: {} });
  ctx.state.locationSecrets = locationSecrets("45.500", "-73.000");
  ctx.state.ownInstructionsBaseline = "Near 45.50";
  const turn = JSON.parse(checkpoint("browser_act"));
  turn.messages[0].content[0].arguments = { point: [45.5, -73], zoom: 173 };
  turn.messages[0].content.push(
    {
      type: "toolCall",
      id: "tail",
      name: "fetch_url",
      arguments: { url: "https://example.test/?lat=45.5" },
    },
    { type: "toolCall", id: "safe", name: "list_calendars", arguments: {} },
  );
  turn.messages.unshift(
    {
      role: "assistant",
      content: [{ type: "toolCall", id: "loc", name: "get_current_location", arguments: {} }],
    },
    {
      role: "toolResult",
      toolCallId: "loc",
      toolName: "get_current_location",
      content: [{ type: "text", text: "45.500,-73.000" }],
      details: { latitude: 45.5 },
    },
  );
  await saveTurnCheckpoint(ctx, JSON.stringify(turn));
  const persisted = JSON.parse(saved.blob);
  expect(persisted.messages[1]).toEqual({
    role: "toolResult",
    toolName: "get_current_location",
    toolCallId: "loc",
    content: [{ type: "text", text: expect.stringContaining("unavailable") }],
  });
  expect(persisted.messages[2].content[0].arguments).toEqual({
    point: ["[redacted]", "[redacted]"],
    zoom: 173,
  });
  expect(persisted.ownInstructionsBaseline).toBe("Near 45.50");
  expect(resumingTurnCheckpointCalls(persisted).map((call) => call.id)).toEqual(["safe"]);
  expect(persisted.messages.slice(-2)).toMatchObject([
    { toolCallId: "pending", isError: true },
    { toolCallId: "tail", isError: true },
  ]);
});

it("carries a deferred save through another turn checkpoint until it is flushed", async () => {
  const turn = checkpoint("browser_act");
  const attempt = () => Object.assign(fixture([tool("browser_act")]), { deps: {} });
  const resumed = attempt();
  await saveTurnCheckpoint(attempt(), turn, undefined, "original-disk");
  expect(restoreTurnCheckpointEffects(resumed, saved.blob, model)).toBe(saved.blob);
  await saveTurnCheckpoint(resumed, turn);
  const final = attempt();
  const persist = vi.fn(async () => undefined).mockRejectedValueOnce(new Error("offline"));
  final.computer.checkpoint = createRunWorkspaceCheckpoint(persist, {
    id: "computer",
    kind: "remote",
  });
  expect(restoreTurnCheckpointEffects(final, saved.blob, model)).toBe(saved.blob);
  await saveTurnForHandback(final, turn, undefined, undefined);
  expect(JSON.parse(saved.blob).pendingWorkspaceSave).toBe("original-disk");
  const next = attempt();
  expect(restoreTurnCheckpointEffects(next, saved.blob, model)).toBe(saved.blob);
  await saveTurnForHandback(next, turn, undefined, undefined);
  const retry = attempt();
  expect(restoreTurnCheckpointEffects(retry, saved.blob, model)).toBe(saved.blob);
  expect(await retry.computer.checkpoint.flush()).toBe(false);
  expect(JSON.parse(saved.blob).pendingWorkspaceSave).toBeUndefined();
});
