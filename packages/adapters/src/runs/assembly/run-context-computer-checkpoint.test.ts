import type { ConnectorTool } from "@rakazo/adapter-kit";
import { toolEffectIdempotencyKey } from "@rakazo/core/node/approval-effect-key";
import type { PrismaClient } from "@rakazo/db";
import { loadRunTurnState, retireIntroTurnCheckpoint } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { namedAgentTools } from "../../runtime/pi/tools/pi-runtime-tools.js";
import { PausedTurnToolsUnavailableError } from "../lifecycle/run-lifecycle.js";
import type { RunContext, RunSource } from "./run-context.js";
import {
  nextMutatingEffectOccurrence,
  restoreTurnCheckpointEffects,
  seedIntroEffectOccurrences,
} from "./run-context.js";

function fixture(
  tools: ConnectorTool[] = [],
  source: Partial<RunSource> = {},
  run: { approved?: string[]; gone?: string[] } = {},
) {
  return {
    runId: "run-1",
    source: { ownerComputerRevoked: false, ...source },
    tools: {
      offered: tools,
      approvedEffects: (run.approved ?? []).map((kind) => ({ kind, request: {} })),
      goneOwnerComputerTools: new Set(run.gone),
    },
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
function checkpoint(name: string, mode?: "main" | "computer", args: Record<string, unknown> = {}) {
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
      { role: "assistant", content: [{ type: "toolCall", id: "pending", name, arguments: args }] },
    ],
  });
}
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
  const named = namedAgentTools(tools).find((entry) => entry.tool.name === "destination.write")!;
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

describe("a routine's turn that waits on the owner's computer", () => {
  const waiting = checkpoint("user_computer_shell");
  // The routine may still use the computer, which is paired but disconnected.
  const routine = { ownerComputerRoutine: true };

  it("waits for a call the owner approved while the computer is only offline", () => {
    const ctx = fixture([], routine, { approved: ["user_computer_shell"] });
    expect(() => restoreTurnCheckpointEffects(ctx, waiting, model)).toThrow(
      PausedTurnToolsUnavailableError,
    );
  });

  it("goes on from a call nothing approved waits for, answered without the tool", () => {
    // An approval for another tool does not hold the turn for the computer.
    const ctx = fixture([], routine, { approved: ["web_fetch"] });
    expect(restoreTurnCheckpointEffects(ctx, waiting, model)).toBe(waiting);
    expect(ctx.state.effects.answeredWithoutTool).toEqual({
      executionId: JSON.stringify(["pi-tool", "main", "pending"]),
      name: "user_computer_shell",
    });
  });

  it("restarts without a call that no retry offers", () => {
    // A turn of any other run that kept no models is restarted, as before.
    expect(restoreTurnCheckpointEffects(fixture(), waiting, model)).toBeUndefined();
    const restarts = (source: Partial<RunSource>, run: { gone?: string[] } = {}) => {
      const ctx = fixture([], { ...routine, ...source }, run);
      expect(restoreTurnCheckpointEffects(ctx, waiting, model)).toBeUndefined();
      expect(ctx.state.restartedWithoutOwnerComputer).toBe(true);
    };
    // The routine's turn may no longer use the computer.
    restarts({ ownerComputerRevoked: true });
    // The bot's settings or the paired device rule the call's tool out.
    restarts({}, { gone: ["user_computer_shell"] });
  });

  // The runtime reaches the screen tools through use_tool, so a saved turn waits on a use_tool
  // call that names one.
  const screen = checkpoint("use_tool", undefined, {
    name: "user_computer_act",
    arguments: { app: "Finder" },
  });
  const answeredScreenCall = {
    executionId: JSON.stringify(["pi-tool", "main", "pending"]),
    name: "user_computer_act",
  };

  it("waits for a call the owner approved on the screen, which the saved turn waits on through use_tool", () => {
    expect(() =>
      restoreTurnCheckpointEffects(
        fixture([], routine, { approved: ["user_computer_act"] }),
        screen,
        model,
      ),
    ).toThrow(PausedTurnToolsUnavailableError);
  });

  it("goes on from a screen call nothing approved waits for, answered without the tool the use_tool call names", () => {
    // An approval for another tool does not hold the turn for the computer.
    const ctx = fixture([], routine, { approved: ["web_fetch"] });
    expect(restoreTurnCheckpointEffects(ctx, screen, model)).toBe(screen);
    expect(ctx.state.effects.answeredWithoutTool).toEqual(answeredScreenCall);
  });

  it("restarts without a screen call the use_tool names, when no retry offers that tool", () => {
    const ctx = fixture([], routine, { gone: ["user_computer_act"] });
    expect(restoreTurnCheckpointEffects(ctx, screen, model)).toBeUndefined();
    expect(ctx.state.restartedWithoutOwnerComputer).toBe(true);
  });

  it("restarts without a screen call the use_tool names once its tool is gone, though another screen tool keeps use_tool listed", () => {
    // The bot's settings turn user_computer_act off and leave user_computer_observe on.
    const ctx = fixture([tool("use_tool"), tool("user_computer_observe")], routine, {
      gone: ["user_computer_act"],
    });
    expect(restoreTurnCheckpointEffects(ctx, screen, model)).toBeUndefined();
    expect(ctx.state.restartedWithoutOwnerComputer).toBe(true);
  });

  it("has nothing to answer while use_tool and the tool it names are offered", () => {
    const ctx = fixture([tool("use_tool"), tool("user_computer_act")], routine);
    expect(restoreTurnCheckpointEffects(ctx, screen, model)).toBe(screen);
    expect(ctx.state.effects.answeredWithoutTool).toBeUndefined();
  });

  // A saved batch: its command waits on the owner, and the screen action after it never started.
  const commandThenScreen = JSON.stringify({
    ...JSON.parse(screen),
    pendingToolCallId: "command",
    messages: [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "command",
            name: "user_computer_shell",
            arguments: { command: "ls" },
          },
          {
            type: "toolCall",
            id: "window",
            name: "use_tool",
            arguments: { name: "user_computer_act", arguments: { app: "Finder" } },
          },
        ],
      },
    ],
  });

  it("goes on from a call the owner answered, though the screen action after it names a tool that is gone", () => {
    // The screen action never started, so nothing it names decides whether the turn can resume.
    const ctx = fixture([tool("user_computer_shell")], routine, { gone: ["user_computer_act"] });
    expect(restoreTurnCheckpointEffects(ctx, commandThenScreen, model)).toBe(commandThenScreen);
    expect(ctx.state.restartedWithoutOwnerComputer).toBeUndefined();
  });
});
