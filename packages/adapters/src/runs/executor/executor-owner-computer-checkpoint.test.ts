import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AssistantMessage, Context, Model, ToolCall } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { APPROVAL_EXPIRED_RESULT } from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DENIED_ACTION_ERROR } from "../../approvals/approval-effect.js";
import type * as ComputerLifecycleModule from "../../computers/computer-lifecycle.js";
import { withHostComputerScreen } from "../../computers/host/host-computer-device.js";
import type { HostComputerRequest } from "../../computers/host/host-computer-protocol.js";
import { startHostComputerServer } from "../../computers/host/host-computer-server.js";
import type { UserDevice, UserDeviceGateway } from "../../computers/host/user-device-protocol.js";
import type { HostScreen } from "../../computers/screens/host-screen.js";
import type * as ModelRolesModule from "../../models/model-roles.js";
import type * as ModelSelectionModule from "../../models/model-selection.js";
import { findConnectedModelCredential } from "../../models/model-selection.js";
import { DesktopSandboxProvider } from "../../providers/computer/desktop/desktop-sandbox.js";
import { FakeWebProvider } from "../../providers/web/fake/fake-web.js";
import { routineComputerFingerprint } from "../../routines/routine-owner-computer.js";
import type * as RunModelModule from "../turn/run-model.js";
import { createRunExecutor } from "./executor.js";

// The runtime is the real one, with Pi's provider transport answered by `fake.stream` and every
// model of the fixture's catalog able to see images.
vi.mock("../../models/model-selection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ModelSelectionModule>()),
  findConnectedModelCredential: vi.fn(async (_prisma, _secrets, _scope, provider) => ({
    id: "main-account",
    provider,
  })),
}));

vi.mock("../../models/model-roles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ModelRolesModule>()),
  resolveMemberMainModel: async ({
    prisma,
  }: {
    prisma: { deploymentSettings: { findUnique: () => Promise<{ defaultModelId: string }> } };
  }) => ({
    provider: "openrouter",
    modelId: (await prisma.deploymentSettings.findUnique()).defaultModelId,
    credentialId: "main-account",
    credential: { id: "main-account" },
    thinkingLevel: "high",
  }),
}));

vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  builtinModels: () => ({
    getModel: (provider: string, id: string) => ({
      provider,
      id,
      name: id,
      api: "openai-completions",
      baseUrl: "https://models.invalid/v1",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 32768,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }),
    streamSimple: (...args: unknown[]) => fake.stream(...args),
  }),
}));
vi.mock("../../runtime/pi/models/pi-local-provider.js", () => ({
  registerLocalProvider: (models: unknown) => models,
}));
vi.mock("../../runtime/pi/models/pi-openai-compatible-provider.js", () => ({
  OPENAI_COMPATIBLE_PROVIDER_ID: "openai-compatible",
  registerOpenAiCompatibleCatalog: (models: unknown) => models,
  registerOpenAiCompatibleRuntime: (models: unknown) => models,
}));

vi.mock("../turn/run-model.js", async (importOriginal) => ({
  ...(await importOriginal<typeof RunModelModule>()),
  resolveModelKey: vi.fn(async () => ({
    apiKey: "fixture-key",
    connectionId: "main-account",
    redact: [],
    acceptsImages: true,
  })),
  resolveConnectedRunModel: vi.fn(
    async (_deps, _scope, provider, id, _register, _required, thinkingLevel, connectionId) => ({
      provider,
      id,
      connectionId,
      thinkingLevel,
      apiKey: "fixture-key",
      acceptsImages: true,
    }),
  ),
  resolveConnectedModelKey: vi.fn(async (_deps, _scope, _provider, _id, _register, _required) => ({
    credential: { id: "main-account" },
    resolved: { apiKey: "fixture-key", redact: [], acceptsImages: true },
  })),
}));

vi.mock("../../computers/computer-lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ComputerLifecycleModule>()),
  acquireComputerExecutionLease: async () => null,
  waitForRunComputerLease: async () => null,
  acquireDedicatedScreenLeaseFence: async (
    _prisma: unknown,
    input: { computerId: string; botId: string; runId: string },
  ) => ({ ...input, fence: 7 }),
  provisionComputer: async () => ({ id: "computer-1", kind: "desktop" }),
}));

import { PiAgentRuntime } from "../../runtime/pi/pi-runtime.js";
import {
  resolveConnectedModelKey,
  resolveConnectedRunModel,
  resolveModelKey,
} from "../turn/run-model.js";

const fake = vi.hoisted(() => ({ stream: vi.fn() }));

type Effect = {
  id: string;
  kind: string;
  idempotencyKey: string;
  status: string;
  request: unknown;
  result?: unknown;
  runId?: string;
  spaceId?: string;
};

/** Whether `value` meets a condition as the gate and the effect store write them. */
function meets(value: unknown, condition: unknown): boolean {
  if (condition === undefined) return true;
  if (condition !== null && typeof condition === "object") {
    const list = (condition as { in?: unknown[] }).in;
    return Array.isArray(list) ? list.includes(value) : true;
  }
  return value === condition;
}

const prompt = "Check the backups";
const mac: UserDevice = { deviceId: "mac", name: "Laptop", platform: "darwin" };
const otherMac: UserDevice = { deviceId: "desk", name: "Desk", platform: "darwin" };
const linux: UserDevice = { deviceId: "pi", name: "Pi", platform: "linux" };
const action = { app: "Finder", actions: [{ kind: "click", element: 1 }] };

let sequence = 0;

/**
 * A routine the owner let use their computer, run by the executor and the real Pi runtime. The
 * owner's Mac is online and they chose a model for computer use, unless said otherwise.
 */
function fixture({
  computerModel = true,
  thisComputer,
}: {
  computerModel?: boolean;
  /** The desktop app's own computer, which the owner let bots use (see withHostComputerScreen). */
  thisComputer?: { url: string; token: string };
} = {}) {
  const runId = `owner-computer-${++sequence}`;
  const effects: Effect[] = [];
  const turnCheckpoints: Array<{ idempotencyKey: string; result: string; request?: unknown }> = [];
  const run = {
    id: runId,
    botId: "bot-1",
    threadId: "thread-1",
    taskId: "task-1",
    spaceId: "space-1",
    userId: "user-1",
    status: "queued",
    trigger: "routine",
    routineId: "routine-1",
    sourceMessageId: null,
    leaseFence: 0,
  };
  /** What the owner and their computers did while the run waited. */
  const world = {
    approved: true,
    online: mac as UserDevice | null,
    paired: [mac, linux],
    /** Tools the bot's settings turn off. */
    disabledTools: [] as string[],
    /** Whether the owner still lets bots use the desktop app's own computer. */
    thisComputerAllowed: Boolean(thisComputer),
    /** Whether the owner's computers can be listed. */
    listUnavailable: false,
    /**
     * Computers that answer a lookup by id while another computer is the default. Empty unless a
     * test says a named computer is online at the same time as `online`.
     */
    alsoOnline: [] as UserDevice[],
  };
  const deviceRequests: HostComputerRequest[] = [];
  const gateway = {
    // The computer the call names, or the one connected now when the call names none. An id that
    // is not that computer is offline, as a lookup of a disconnected paired computer is, unless
    // `alsoOnline` says that named computer answers too.
    connected: vi.fn(async (_userId: string, deviceId?: string) => {
      if (deviceId === undefined) return world.online;
      if (world.online?.deviceId === deviceId) return world.online;
      return world.alsoOnline.find((computer) => computer.deviceId === deviceId) ?? null;
    }),
    list: async () => {
      if (world.listUnavailable) throw new Error("The database does not answer.");
      return world.paired.map((computer) => ({
        deviceId: computer.deviceId,
        name: computer.name,
        platform: computer.platform,
        connected: computer.deviceId === world.online?.deviceId,
      }));
    },
    pairedSince: vi.fn(async () => new Date(0)),
    async *request<T>(_userId: string, request: HostComputerRequest) {
      deviceRequests.push(request);
      yield (request.method === "screenAct" ? { completed: 1 } : { code: 0 }) as T;
    },
  } satisfies UserDeviceGateway;
  const ofRun = (effect: Effect, where: Record<string, unknown> = {}) =>
    Object.entries(where).every(
      ([key, condition]) => key in effect && meets(effect[key as keyof Effect], condition),
    );
  const externalEffect = {
    findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
      effects.find((effect) => ofRun(effect, where)),
    ),
    findMany: vi.fn(async ({ where }: { where?: Record<string, unknown> } = {}) =>
      where?.kind === "runtime_checkpoint"
        ? turnCheckpoints.map((row) => ({
            ...row,
            kind: "runtime_checkpoint",
            status: "runtime_checkpoint",
            runId: run.id,
          }))
        : effects.filter((effect) => ofRun(effect, where)),
    ),
    upsert: vi.fn(
      async ({
        where,
        create,
        update,
      }: {
        where: { idempotencyKey: string };
        create: { result: string; request?: unknown };
        update?: { result?: string };
      }) => {
        const existing = turnCheckpoints.find((row) => row.idempotencyKey === where.idempotencyKey);
        if (existing) Object.assign(existing, update ?? create);
        else
          turnCheckpoints.push({
            idempotencyKey: where.idempotencyKey,
            result: create.result,
            request: create.request,
          });
      },
    ),
    deleteMany: vi.fn(async ({ where }: { where?: { kind?: string } }) => {
      if (where?.kind !== "runtime_checkpoint") return { count: 0 };
      const count = turnCheckpoints.length;
      turnCheckpoints.length = 0;
      return { count };
    }),
    findUnique: vi.fn(
      async ({ where }: { where: { id?: string; idempotencyKey?: string } }) =>
        effects.find((effect) =>
          where.id !== undefined
            ? effect.id === where.id
            : effect.idempotencyKey === where.idempotencyKey,
        ) ?? null,
    ),
    create: vi.fn(async ({ data }: { data: Omit<Effect, "id"> }) => {
      const effect = { ...data, id: `effect-${effects.length + 1}` };
      effects.push(effect);
      return { ...effect };
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Effect> }) => {
      Object.assign(effects.find((effect) => effect.id === where.id)!, data);
    }),
    updateMany: vi.fn(
      async ({ where, data }: { where: Record<string, unknown>; data: Partial<Effect> }) => {
        const matching = effects.filter((effect) => ofRun(effect, where));
        for (const effect of matching) Object.assign(effect, data);
        return { count: matching.length };
      },
    ),
  };
  const prisma = {
    $transaction: vi.fn(async (work: (tx: unknown) => unknown) => work(prisma)),
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async () => []),
    space: { findUnique: vi.fn(async () => null), count: vi.fn(async () => 0) },
    spaceMember: { findUnique: vi.fn(async () => ({ id: "member-1" })) },
    user: { findUnique: vi.fn(async () => null), count: vi.fn(async () => 0) },
    run: {
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => run),
      findUniqueOrThrow: vi.fn(async () => run),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(run, data);
        return { count: 1 };
      }),
    },
    bot: {
      findFirst: vi.fn(async () => ({ id: run.botId, userId: "user-1" })),
      findUniqueOrThrow: vi.fn(async () => ({
        id: run.botId,
        userId: "user-1",
        name: "Assistant",
        description: "Test assistant",
        instructions: "",
        color: "#8B5CF6",
        notifyOnFinish: true,
        modelProvider: null,
        modelId: null,
        thinkingLevel: null,
        autoSpeak: false,
        replyMode: "chat",
        disabledBuiltinTools: world.disabledTools,
        fleetManagement: false,
        computerId: "computer-1",
        computer: { id: "computer-1", scope: "dedicated" },
      })),
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => ({
        fleetManagement: false,
        disabledBuiltinTools: world.disabledTools,
      })),
    },
    attempt: {
      create: vi.fn(async () => ({ id: "attempt-1" })),
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 1),
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    thread: {
      findUniqueOrThrow: vi.fn(async () => ({ id: run.threadId, groupId: null })),
      findUnique: vi.fn(async () => ({ id: run.threadId, groupId: null })),
      update: vi.fn(async () => ({ nextMessageSeq: 2, nextEventSeq: 2 })),
    },
    message: {
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "message-1",
        createdAt: new Date(),
        ...data,
      })),
    },
    event: { create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data) },
    task: {
      findUniqueOrThrow: vi.fn(async () => ({ id: run.taskId, prompt })),
      findUnique: vi.fn(async () => ({ id: run.taskId, prompt })),
    },
    connection: { findMany: vi.fn(async () => []) },
    userModelPreference: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    userModelCredential: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
    userModelRoleChoice: {
      findMany: vi.fn(async ({ where }: { where?: { role?: string } }) =>
        where?.role === "computer" && computerModel
          ? [
              {
                position: 0,
                provider: "openrouter",
                modelId: "computer-c",
                credentialId: "computer-account",
                thinkingLevel: null,
              },
            ]
          : [],
      ),
    },
    secret: { findMany: vi.fn(async () => []), count: vi.fn(async () => 0) },
    usageRecord: {
      createMany: vi.fn(async () => ({ count: 1 })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    modelCreditEntry: { findUnique: vi.fn(async () => null), count: vi.fn(async () => 0) },
    deploymentSettings: {
      findUnique: vi.fn(async () => ({
        defaultModelProvider: "openrouter",
        defaultModelId: "main-a",
        computerHost: world.thisComputerAllowed ? "this-mac" : null,
        updatedAt: new Date(0),
      })),
    },
    taughtSkill: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
    computer: {
      findUnique: vi.fn(async () => null),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    chatGroup: { findMany: vi.fn(async () => []) },
    botEmailAddress: { findUnique: vi.fn(async () => null) },
    botSection: { findMany: vi.fn(async () => []) },
    vaultCredential: { findMany: vi.fn(async () => []) },
    agentSkill: { findMany: vi.fn(async () => []) },
    scratchpadItem: { findMany: vi.fn(async () => []), count: vi.fn(async () => 0) },
    board: { findUnique: vi.fn(async () => null) },
    spaceSettingOverride: { findUnique: vi.fn(async () => null) },
    actionApprovalRule: { findMany: vi.fn(async () => []) },
    userActionApprovalRule: { findMany: vi.fn(async () => []) },
    routine: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => ({
        name: "Backups",
        timezone: "UTC",
        userId: "user-1",
        botId: run.botId,
        inChat: false,
        watch: null,
        computerPromptHash: world.approved ? routineComputerFingerprint(prompt, []) : null,
        bot: { userId: "user-1" },
      })),
      count: vi.fn(async () => 0),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    actionAutoReviewPreference: { findUnique: vi.fn(async () => null) },
    userActionAutoReviewPreference: {
      findUnique: vi.fn(async () => ({ enabled: false, skipApprovals: false })),
    },
    steeringMessage: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    externalEffect,
  };
  const pauseRunForInput = vi.fn(async () => {
    run.status = "waiting_input";
    return { continuationRunId: null };
  });
  const finalizeRun = vi.fn(async () => ({ continuationRunId: null }));
  const runtime = new PiAgentRuntime();
  /** Each attempt's request, as the executor handed it to the runtime. */
  const turns: AgentRunRequest[] = [];
  const runtimeRun = vi.fn(async function* (request: AgentRunRequest, context: never) {
    turns.push(request);
    yield* runtime.run(request, context);
  });
  const executor = createRunExecutor({
    deploymentModelKey: "fixture-model-key",
    prisma,
    runtime: { describe: () => ({ capabilities: { scripted: false } }), run: runtimeRun },
    connector: {
      discoverTools: async () => [],
      resolveCall: async () => undefined,
      execute: async function* () {},
    },
    sandbox: { describe: () => ({ capabilities: { graphical: true } }) },
    memory: { read: async () => ({ documents: [] }) },
    memoryProviders: { resolve: async () => null },
    events: {
      claimSteering: vi.fn(async () => []),
      append: vi.fn(async () => undefined),
      notify: vi.fn(async () => undefined),
      pauseRunForInput,
      finalizeRun,
    },
    jobs: { enqueue: vi.fn(async () => undefined) },
    secrets: [],
    secretStore: { load: async () => "fake-review-api-key" },
    web: new FakeWebProvider(),
    userDevices: thisComputer
      ? withHostComputerScreen(gateway, {
          prisma: prisma as unknown as PrismaClient,
          sandboxKind: "docker",
          ...thisComputer,
        })
      : gateway,
  } as unknown as Parameters<typeof createRunExecutor>[0]);
  return {
    effects,
    world,
    deviceRequests,
    turns,
    pauseRunForInput,
    finalizeRun,
    /** The turn the runtime saved when the run paused. */
    savedTurn: () =>
      JSON.parse(turnCheckpoints[0]!.result) as {
        pendingToolCallId: string;
        executionMode: string;
        ownerComputerRoutine?: boolean;
        computerMode?: { mode: string };
      },
    async run() {
      run.status = "queued";
      await executor.continueRun(run.id, "worker-1");
    },
  };
}

function respond(target: Model<"openai-completions">, calls: ToolCall[] = []) {
  const message: AssistantMessage = {
    role: "assistant",
    api: target.api,
    provider: target.provider,
    model: target.id,
    content: calls.length
      ? calls
      : [
          {
            type: "text",
            text: "Done",
          },
        ],
    stopReason: calls.length ? "toolUse" : "stop",
    timestamp: 1,
    usage: {
      input: 4,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 6,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  const stream = new AssistantMessageEventStream();
  stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
  stream.end(message);
  return stream;
}

/**
 * Each model call answers with the next step's calls, and with the reply once the steps run out.
 * Returns what each call was sent.
 */
function script(steps: ToolCall[][], onCall?: (turn: number, context: Context) => void) {
  const contexts: Context[] = [];
  fake.stream.mockImplementation((target: Model<"openai-completions">, context: Context) => {
    contexts.push(context);
    onCall?.(contexts.length, context);
    return respond(target, steps.shift());
  });
  return contexts;
}

/** The tools one model call may call. Pi declares them on a turn's system messages, each of which adds tools and takes some away. */
const offered = (context: Context) => {
  const names = new Set<string>();
  for (const message of context.messages) {
    if (message.role !== "system") continue;
    const changes = message as {
      toolsAdded?: Array<{ name: string }>;
      toolsRemoved?: Array<{ name: string }>;
    };
    for (const tool of changes.toolsRemoved ?? []) names.delete(tool.name);
    for (const tool of changes.toolsAdded ?? []) names.add(tool.name);
  }
  return [...names];
};
/** Each tool result one model call read: the call it answers, and its content. */
const results = (context: Context) =>
  context.messages.flatMap((message) =>
    message.role === "toolResult"
      ? [
          [
            message.toolCallId,
            message.content.flatMap((part) => (part.type === "text" ? part.text : "")).join(""),
          ] as const,
        ]
      : [],
  );
/** The tools that reach the owner's computer, directly or through use_tool. */
const computerTools = (tools: string[]) =>
  tools.filter((tool) => tool.startsWith("user_computer_") || tool === "use_tool");
const completed = expect.objectContaining({ outcome: "completed" });

// The runtime reaches the owner's screen through use_tool, so that is how the model calls it.
const act: ToolCall = {
  type: "toolCall",
  id: "act",
  name: "use_tool",
  arguments: { name: "user_computer_act", arguments: action },
};
const observe: ToolCall = {
  type: "toolCall",
  id: "window",
  name: "use_tool",
  arguments: { name: "user_computer_observe", arguments: { app: "Finder" } },
};
const command: ToolCall = {
  type: "toolCall",
  id: "command",
  name: "user_computer_shell",
  arguments: { command: "ls" },
};
// With a model chosen for computer use the screen tools belong to computer mode: the main model
// hands the work over, and that model reaches the owner's screen.
const enter: ToolCall = {
  type: "toolCall",
  id: "enter",
  name: "enter_computer_mode",
  arguments: { goal: "Click in Finder" },
};
const leave: ToolCall = {
  type: "toolCall",
  id: "leave",
  name: "leave_computer_mode",
  arguments: { summary: "Clicked" },
};

beforeEach(() => {
  fake.stream.mockReset();
  vi.mocked(resolveModelKey).mockClear();
  vi.mocked(resolveConnectedModelKey).mockClear();
  vi.mocked(resolveConnectedRunModel).mockClear();
  vi.mocked(findConnectedModelCredential).mockClear();
});

describe("a routine the owner let use their computer, resumed by the Pi runtime", () => {
  /** The run asks before a screen action in Finder while the Mac is online, and saves its turn. */
  const askForScreenAction = async (f: ReturnType<typeof fixture>) => {
    script([[enter], [act]]);
    await f.run();
    expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    expect(f.savedTurn()).toMatchObject({
      pendingToolCallId: "act",
      executionMode: "sequential",
      ownerComputerRoutine: true,
    });
    const effect = f.effects.find((entry) => entry.kind === "user_computer_act")!;
    expect(effect.status).toBe("intended");
    return effect;
  };

  it("goes on from a screen action the owner denied while their computer is only offline", async () => {
    const f = fixture();
    const effect = await askForScreenAction(f);
    // The turn was saved in computer mode, waiting on the use_tool call the runtime made of it.
    expect(f.savedTurn().computerMode?.mode).toBe("computer");

    // The owner denies it, and their computer is offline when the run resumes.
    effect.status = "denied";
    f.world.online = null;
    const resumed = script([[leave]]);
    await f.run();
    // The turn goes on from its saved call, in the mode it was saved in. The model may call no
    // computer tool, and reads the owner's answer under the id it gave the call.
    expect(resumed).toHaveLength(2);
    // The computer is only offline, so the tools stay offered. The screen tools are reached
    // through use_tool.
    expect(computerTools(offered(resumed[0]!))).toEqual([
      "use_tool",
      "user_computer_list",
      "user_computer_shell",
    ]);
    expect(offered(resumed[0]!)).toContain("leave_computer_mode");
    expect(results(resumed[0]!)).toEqual([
      ["enter", "Click in Finder"],
      ["act", expect.stringContaining(DENIED_ACTION_ERROR)],
    ]);
    expect(f.turns.at(-1)!.replayTools ?? []).toEqual([]);
    expect(f.effects.map((entry) => [entry.kind, entry.status])).toEqual([
      ["user_computer_act", "denied"],
    ]);
    expect(f.finalizeRun).toHaveBeenLastCalledWith(completed);
    expect(f.deviceRequests).toEqual([]);
  });

  it("answers an expired screen approval with that expiry when the Mac is offline and a Linux computer is connected", async () => {
    const f = fixture();
    const effect = await askForScreenAction(f);
    // The card expired: a denial that already carries its result, so a later call may ask again.
    effect.status = "denied";
    effect.result = APPROVAL_EXPIRED_RESULT;
    // The Mac that could run the action is offline. A paired Linux computer stays connected.
    f.world.online = linux;
    const again: ToolCall = { ...act, id: "again" };
    const resumed = script([[again]], (turn) => {
      // The saved call has been answered. The Mac is back before the model's next call runs.
      if (turn === 1) f.world.online = mac;
    });
    await f.run();
    expect(resumed).toHaveLength(1);
    expect(results(resumed[0]!)).toEqual([
      ["enter", "Click in Finder"],
      ["act", expect.stringContaining(APPROVAL_EXPIRED_RESULT.error)],
    ]);
    // The same action in a new call asks again. It does not reuse the expired card.
    expect(f.pauseRunForInput).toHaveBeenCalledTimes(2);
    expect(f.effects.map((entry) => [entry.kind, entry.status])).toEqual([
      ["user_computer_act", "denied"],
      ["user_computer_act", "intended"],
    ]);
    expect(f.effects[0]!.result).toEqual(APPROVAL_EXPIRED_RESULT);
    expect(f.finalizeRun).not.toHaveBeenCalled();
    expect(f.deviceRequests).toEqual([]);
  });

  it("answers a denied screen action with that denial when the Mac is offline and a Linux computer is connected", async () => {
    const f = fixture();
    const effect = await askForScreenAction(f);
    effect.status = "denied";
    // The Mac that could run the action is offline. A paired Linux computer stays connected.
    f.world.online = linux;
    const resumed = script([[leave]]);
    await f.run();
    expect(resumed).toHaveLength(2);
    expect(computerTools(offered(resumed[0]!))).toEqual([
      "use_tool",
      "user_computer_list",
      "user_computer_shell",
    ]);
    expect(results(resumed[0]!)).toEqual([
      ["enter", "Click in Finder"],
      ["act", expect.stringContaining(DENIED_ACTION_ERROR)],
    ]);
    expect(f.turns.at(-1)!.replayTools ?? []).toEqual([]);
    expect(f.effects.map((entry) => [entry.kind, entry.status])).toEqual([
      ["user_computer_act", "denied"],
    ]);
    expect(f.finalizeRun).toHaveBeenLastCalledWith(completed);
    expect(f.deviceRequests).toEqual([]);
  });

  it("restarts to the approved prompt alone once the computer is turned off, ending a screen action the owner denied", async () => {
    const f = fixture();
    const effect = await askForScreenAction(f);
    effect.status = "denied";
    f.world.approved = false;
    f.world.online = null;
    const restarted = script([[]]);
    await f.run();
    // What the saved turn read of the computer stays out of the bot's own tools: the new turn is
    // offered only the web and the owner's answers, and is asked nothing of the call.
    expect(f.turns.at(-1)!.turnCheckpoint).toBeUndefined();
    expect(restarted).toHaveLength(1);
    expect(computerTools(offered(restarted[0]!))).toEqual([]);
    expect(offered(restarted[0]!)).toEqual(
      expect.arrayContaining(["ask_user", "web_fetch", "web_search"]),
    );
    expect(results(restarted[0]!)).toEqual([]);
    expect(effect.status).toBe("denied");
    expect(f.finalizeRun).toHaveBeenLastCalledWith(completed);
    expect(f.deviceRequests).toEqual([]);
  });

  it("settles an approved screen action and restarts once the bot's settings turn off its tool, though the other screen tool stays on", async () => {
    const f = fixture();
    const effect = await askForScreenAction(f);
    effect.status = "approved";
    // The other screen tool stays on, so the run still lists use_tool.
    f.world.disabledTools = ["user_computer_act"];
    const restarted = script([[]]);
    await f.run();
    expect(f.turns.at(-1)!.turnCheckpoint).toBeUndefined();
    expect(restarted).toHaveLength(1);
    expect(offered(restarted[0]!)).toContain("use_tool");
    // The approved action can run in no attempt, so it is settled as not done and the new turn is
    // told nothing of it.
    expect(results(restarted[0]!)).toEqual([]);
    expect(effect.status).toBe("completed");
    expect(JSON.stringify(effect.result)).toContain("was not done");
    expect(f.finalizeRun).toHaveBeenLastCalledWith(completed);
    expect(f.deviceRequests).toEqual([]);
  });

  it("goes on from a denied command followed by a screen action that never started", async () => {
    const f = fixture();
    script([[command, observe]]);
    await f.run();
    expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    // The command asked first, so the screen action after it in the same batch never started.
    expect(f.savedTurn()).toMatchObject({
      pendingToolCallId: "command",
      executionMode: "sequential",
    });
    expect(f.effects.map((entry) => entry.kind)).toEqual(["user_computer_shell"]);

    f.effects[0]!.status = "denied";
    f.world.online = null;
    const resumed = script([[]]);
    await f.run();
    expect(resumed).toHaveLength(1);
    expect(computerTools(offered(resumed[0]!))).toEqual([
      "use_tool",
      "user_computer_list",
      "user_computer_shell",
    ]);
    // The command is answered with what the owner said. The screen action never started. The main
    // model is not in computer mode, so it is told to enter that mode, and the turn goes on.
    expect(results(resumed[0]!)).toEqual([
      ["command", expect.stringContaining(DENIED_ACTION_ERROR)],
      ["window", "Enter top-level computer mode before using computer tools"],
    ]);
    expect(f.turns.at(-1)!.replayTools ?? []).toEqual([]);
    expect(f.effects.map((entry) => [entry.kind, entry.status])).toEqual([
      ["user_computer_shell", "denied"],
    ]);
    expect(f.finalizeRun).toHaveBeenLastCalledWith(completed);
    expect(f.deviceRequests).toEqual([]);
  });

  it.each<[string, string[], string[]]>([
    [
      "both screen tools",
      ["user_computer_observe", "user_computer_act"],
      ["user_computer_list", "user_computer_shell"],
    ],
    // The other screen tool keeps use_tool listed, though it cannot run the action.
    [
      "only user_computer_act",
      ["user_computer_act"],
      ["use_tool", "user_computer_list", "user_computer_shell"],
    ],
  ])(
    "goes on from a denied command followed by a screen action that never started, though the bot's settings turn off %s",
    async (_turnedOff, disabledTools, computerToolsOffered) => {
      const f = fixture();
      script([[command, { ...act, id: "window" }]]);
      await f.run();
      expect(f.pauseRunForInput).toHaveBeenCalledOnce();
      // The command asked first, so the screen action after it in the same batch never started.
      expect(f.savedTurn()).toMatchObject({
        pendingToolCallId: "command",
        executionMode: "sequential",
      });
      expect(f.effects.map((entry) => entry.kind)).toEqual(["user_computer_shell"]);

      // The command is still offered.
      f.effects[0]!.status = "denied";
      f.world.disabledTools = disabledTools;
      const resumed = script([[]]);
      await f.run();
      // The action never started, so nothing it names restarts the turn. The command is answered
      // with what the owner said, the action is not run, and the turn goes on.
      expect(resumed).toHaveLength(1);
      expect(computerTools(offered(resumed[0]!)).sort()).toEqual(computerToolsOffered);
      expect(results(resumed[0]!)).toEqual([
        ["command", expect.stringContaining(DENIED_ACTION_ERROR)],
        ["window", expect.stringContaining("user_computer_act was not run")],
      ]);
      // The command's tool is still offered, so none is kept for the replay.
      expect(f.turns.at(-1)!.replayTools).toEqual([]);
      expect(f.effects.map((entry) => [entry.kind, entry.status])).toEqual([
        ["user_computer_shell", "denied"],
      ]);
      expect(f.finalizeRun).toHaveBeenLastCalledWith(completed);
      expect(f.deviceRequests).toEqual([]);
    },
  );

  it("goes on from two screen actions the owner denied while their computer is offline, and does not run the second", async () => {
    // The owner chose no model for computer use, so their main model works the screen itself.
    const f = fixture({ computerModel: false });
    script([[act, { ...act, id: "later" }]]);
    await f.run();
    expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    // The first action asked, so the second after it in the same batch never started.
    expect(f.savedTurn()).toMatchObject({ pendingToolCallId: "act", executionMode: "sequential" });
    expect(f.effects.map((entry) => entry.kind)).toEqual(["user_computer_act"]);

    f.effects[0]!.status = "denied";
    f.world.online = null;
    const resumed = script([[]]);
    await f.run();
    expect(resumed).toHaveLength(1);
    expect(computerTools(offered(resumed[0]!))).toEqual([
      "use_tool",
      "user_computer_list",
      "user_computer_shell",
    ]);
    // The first action is answered with what the owner said. The second never started. The screen
    // tool stays offered, so it is refused as a repeat of that denial and is not run.
    expect(results(resumed[0]!)).toEqual([
      ["act", expect.stringContaining(DENIED_ACTION_ERROR)],
      ["later", expect.stringContaining(DENIED_ACTION_ERROR)],
    ]);
    expect(f.turns.at(-1)!.replayTools ?? []).toEqual([]);
    expect(f.effects.map((entry) => [entry.kind, entry.status])).toEqual([
      ["user_computer_act", "denied"],
      ["user_computer_act", "denied"],
    ]);
    expect(f.finalizeRun).toHaveBeenLastCalledWith(completed);
    expect(f.deviceRequests).toEqual([]);
  });

  it("answers a denied command once, and refuses that call's id and tool when the model uses them again", async () => {
    const f = fixture();
    script([[command]]);
    await f.run();
    expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    f.effects[0]!.status = "denied";
    f.world.online = null;
    // A provider can number a later call like an earlier one, so the model's next call carries the
    // same id and tool as the call the saved turn waits on.
    let handedAgain: Promise<unknown> | undefined;
    const resumed = script([[{ ...command, arguments: { command: "whoami" } }], []], (turn) => {
      // A runtime that handed the run that later call would present the same id and tool.
      if (turn === 2)
        handedAgain = f.turns.at(-1)!.executeTool!(
          "user_computer_shell",
          { command: "whoami" },
          JSON.stringify(["pi-tool", "main", "command"]),
        );
    });
    await f.run();
    // The computer is only offline, so the tool stays offered. The model read the owner's answer.
    expect(computerTools(offered(resumed[0]!))).toEqual([
      "use_tool",
      "user_computer_list",
      "user_computer_shell",
    ]);
    expect(results(resumed[0]!)).toEqual([
      ["command", expect.stringContaining(DENIED_ACTION_ERROR)],
    ]);
    // The tool stays offered, so the later call is refused as a repeat of the denial. It opens no
    // card and runs nothing on the computer.
    expect(results(resumed[1]!)).toEqual([
      ["command", expect.stringContaining(DENIED_ACTION_ERROR)],
      ["command_1", expect.stringContaining(DENIED_ACTION_ERROR)],
    ]);
    expect(await handedAgain).toEqual({
      error: DENIED_ACTION_ERROR,
    });
    expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    // The saved denial, the model's later call, and the call handed with the same id.
    expect(f.effects.map((entry) => [entry.kind, entry.status])).toEqual([
      ["user_computer_shell", "denied"],
      ["user_computer_shell", "denied"],
      ["user_computer_shell", "denied"],
    ]);
    expect(f.finalizeRun).toHaveBeenLastCalledWith(completed);
    expect(f.deviceRequests).toEqual([]);
  });

  it("keeps an approved screen action waiting while the Mac that can run it is only offline, then runs it", async () => {
    // The owner chose no model for computer use, so their main model works the screen itself.
    const f = fixture({ computerModel: false });
    script([[act]]);
    await f.run();
    expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    const effect = f.effects.find((entry) => entry.kind === "user_computer_act")!;
    effect.status = "approved";
    // The Mac goes offline. The owner's other computer is online, and has no screen.
    f.world.online = linux;
    await expect(f.run()).rejects.toMatchObject({
      cause: { name: "PausedTurnToolsUnavailableError" },
    });
    // The approval stands and the saved turn is kept for the Mac: nothing was settled as not done.
    expect(fake.stream).toHaveBeenCalledTimes(1);
    expect(effect.status).toBe("approved");
    expect(f.deviceRequests).toEqual([]);

    // The Mac is back. The action the owner approved runs once, and the turn goes on.
    f.world.online = mac;
    script([[]]);
    await f.run();
    expect(f.deviceRequests).toEqual([
      {
        method: "screenAct",
        app: "Finder",
        actions: action.actions,
        botId: "bot-1",
        runId: f.turns[0]!.runId,
      },
    ]);
    expect(effect.status).toBe("completed");
    expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    expect(f.finalizeRun).toHaveBeenLastCalledWith(completed);
  });

  it("keeps an approved screen action waiting while the Mac is offline and the owner's computers cannot be listed", async () => {
    // The owner chose no model for computer use, so their main model works the screen itself.
    const f = fixture({ computerModel: false });
    script([[act]]);
    await f.run();
    expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    const effect = f.effects.find((entry) => entry.kind === "user_computer_act")!;
    effect.status = "approved";

    // The Mac goes offline, and the owner's computers cannot be listed. Which of them is paired is
    // not known, so no tool is taken for gone: the run waits, and the approval stands with it.
    Object.assign(f.world, { online: null, listUnavailable: true });
    script([[]]);
    await expect(f.run()).rejects.toMatchObject({
      cause: { name: "PausedTurnToolsUnavailableError" },
    });
    expect(fake.stream).toHaveBeenCalledTimes(1);
    expect(effect.status).toBe("approved");
    expect(f.deviceRequests).toEqual([]);

    // The Mac is back. The action the owner approved runs once, though the list still cannot be read.
    f.world.online = mac;
    script([[]]);
    await f.run();
    expect(f.deviceRequests).toEqual([
      {
        method: "screenAct",
        app: "Finder",
        actions: action.actions,
        botId: "bot-1",
        runId: f.turns[0]!.runId,
      },
    ]);
    expect(effect.status).toBe("completed");
    expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    expect(f.finalizeRun).toHaveBeenLastCalledWith(completed);
  });

  it("keeps an approved screen action for an offline Mac while another Mac is online and the computers cannot be listed", async () => {
    // The owner chose no model for computer use, so their main model works the screen itself.
    const f = fixture({ computerModel: false });
    const named: ToolCall = {
      ...act,
      arguments: { name: "user_computer_act", arguments: { ...action, computerId: mac.deviceId } },
    };
    script([[named]]);
    await f.run();
    expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    const effect = f.effects.find((entry) => entry.kind === "user_computer_act")!;
    effect.status = "approved";

    // The named Mac is offline. Another Mac is online, and the list of computers cannot be read.
    f.world.paired = [mac, otherMac];
    f.world.online = otherMac;
    f.world.listUnavailable = true;
    script([[]]);
    await expect(f.run()).rejects.toMatchObject({
      cause: { name: "PausedTurnToolsUnavailableError" },
    });
    expect(fake.stream).toHaveBeenCalledTimes(1);
    expect(effect.status).toBe("approved");
    expect(effect.result).toBeUndefined();
    expect(f.deviceRequests).toEqual([]);

    // The named Mac is back. The action the owner approved runs once, though the list still cannot
    // be read.
    f.world.online = mac;
    script([[]]);
    await f.run();
    expect(f.deviceRequests).toEqual([
      {
        method: "screenAct",
        app: "Finder",
        actions: action.actions,
        botId: "bot-1",
        runId: f.turns[0]!.runId,
      },
    ]);
    expect(effect.status).toBe("completed");
    expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    expect(f.finalizeRun).toHaveBeenLastCalledWith(completed);
  });

  it("runs an approved screen action that names an online Mac when the list cannot be read and a Linux computer is the default", async () => {
    const f = fixture({ computerModel: false });
    const named: ToolCall = {
      ...act,
      arguments: { name: "user_computer_act", arguments: { ...action, computerId: mac.deviceId } },
    };
    script([[named]]);
    await f.run();
    expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    const effect = f.effects.find((entry) => entry.kind === "user_computer_act")!;
    effect.status = "approved";

    // The list cannot be read. Linux is the default and has no screen. The named Mac is online.
    f.world.online = linux;
    f.world.alsoOnline = [mac];
    f.world.listUnavailable = true;
    script([[]]);
    await f.run();
    expect(f.deviceRequests).toEqual([
      {
        method: "screenAct",
        app: "Finder",
        actions: action.actions,
        botId: "bot-1",
        runId: f.turns[0]!.runId,
      },
    ]);
    expect(effect.status).toBe("completed");
    expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    expect(f.finalizeRun).toHaveBeenLastCalledWith(completed);
  });

  it("does not run an approved screen action that names an online Linux computer when the list cannot be read", async () => {
    const f = fixture({ computerModel: false });
    const named: ToolCall = {
      ...act,
      arguments: {
        name: "user_computer_act",
        arguments: { ...action, computerId: linux.deviceId },
      },
    };
    script([[named]]);
    await f.run();
    expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    const effect = f.effects.find((entry) => entry.kind === "user_computer_act")!;
    effect.status = "approved";

    // The computer the call names is online, and it has no screen. The list cannot be read.
    f.world.online = linux;
    f.world.listUnavailable = true;
    script([[]]);
    await expect(f.run()).rejects.toMatchObject({
      cause: { name: "PausedTurnToolsUnavailableError" },
    });
    expect(fake.stream).toHaveBeenCalledTimes(1);
    expect(effect.status).toBe("approved");
    expect(effect.result).toBeUndefined();
    expect(f.deviceRequests).toEqual([]);
  });

  it("runs an approved screen action that names no computer when the list cannot be read and the default Mac is online", async () => {
    const f = fixture({ computerModel: false });
    script([[act]]);
    await f.run();
    expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    const effect = f.effects.find((entry) => entry.kind === "user_computer_act")!;
    effect.status = "approved";

    // No computerId: the call uses whichever computer is connected. That Mac is online.
    f.world.paired = [mac, otherMac];
    f.world.online = mac;
    f.world.listUnavailable = true;
    script([[]]);
    await f.run();
    expect(f.deviceRequests).toEqual([
      {
        method: "screenAct",
        app: "Finder",
        actions: action.actions,
        botId: "bot-1",
        runId: f.turns[0]!.runId,
      },
    ]);
    expect(effect.status).toBe("completed");
    expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    expect(f.finalizeRun).toHaveBeenLastCalledWith(completed);
  });

  it("keeps an approved screen action waiting while the desktop app's own computer is only offline, then runs it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-owner-computer-"));
    const token = "cd".repeat(32);
    const screenAct = vi.fn(async () => ({ completed: 1 }));
    const screen: HostScreen = {
      observe: vi.fn(async (_scope, app) => ({ app, tree: "[1] button Save" })),
      act: screenAct,
      close: vi.fn(async () => undefined),
    };
    const server = await startHostComputerServer({
      root,
      token,
      hostname: "127.0.0.1",
      screen,
    });
    server.setEnabled(true);
    // The desktop app runs on a Mac, whose screen a model can work.
    const environment = vi
      .spyOn(DesktopSandboxProvider.prototype, "environment")
      .mockResolvedValue({ platform: "darwin", home: "/Users/fake", shell: "/bin/zsh" });
    try {
      // The owner chose no model for computer use. The desktop app's computer is their only one.
      const f = fixture({
        computerModel: false,
        thisComputer: { url: `http://127.0.0.1:${server.port}`, token },
      });
      Object.assign(f.world, { online: null, paired: [] });
      script([[act]]);
      await f.run();
      expect(f.pauseRunForInput).toHaveBeenCalledOnce();
      const effect = f.effects.find((entry) => entry.kind === "user_computer_act")!;
      effect.status = "approved";

      // The desktop app stops answering, as it does while its window shows another server. The
      // owner's grant stands, so the computer is only offline: the run waits, and the approval
      // stands with it.
      server.setEnabled(false);
      script([[]]);
      await expect(f.run()).rejects.toMatchObject({
        cause: { name: "PausedTurnToolsUnavailableError" },
      });
      expect(fake.stream).toHaveBeenCalledTimes(1);
      expect(effect.status).toBe("approved");

      // The desktop app answers again, and the action the owner approved runs once.
      server.setEnabled(true);
      await f.run();
      expect(screenAct).toHaveBeenCalledOnce();
      expect(effect.status).toBe("completed");
      expect(f.pauseRunForInput).toHaveBeenCalledOnce();
      expect(f.finalizeRun).toHaveBeenLastCalledWith(completed);
    } finally {
      environment.mockRestore();
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
