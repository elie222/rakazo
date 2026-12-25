import type { LocalComputerSizing } from "@rakazo/adapter-kit";
import type { Actor, LocalComputerResources } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { deploymentModelChangesScope, Prisma } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { appHandler, handle } from "../router-test-support.js";

const actor = {
  spaceId: "workspace-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: true,
} satisfies Actor;

const customResources: LocalComputerResources = {
  memoryGb: 6,
  cpus: 4,
  screenTimeoutSeconds: 15,
  autoRecovery: false,
};

const defaultResources: LocalComputerResources = {
  memoryGb: 4,
  cpus: 2,
  screenTimeoutSeconds: 120,
  autoRecovery: true,
};

interface FixtureOptions {
  computer?: { id: string; scope: string; kind: string } | null;
  computerSwitching?: boolean;
  computerId?: string | null;
  localResources?: LocalComputerResources | null;
  deployment?: LocalComputerResources | null;
  owner?: string;
  spaceRole?: string | null;
  lockedSpaceRole?: string;
  desktopHostChoiceEnabled?: boolean;
  updateCount?: number;
  connectScreen?: (
    ref: unknown,
    request: unknown,
    context: { signal: AbortSignal },
  ) => Promise<unknown>;
  localSizing?: LocalComputerSizing;
}

function fixture(options: FixtureOptions = {}) {
  const selected =
    options.computer === undefined
      ? { id: "computer-1", scope: "dedicated", kind: "local-vm" }
      : options.computer;
  const computer = selected
    ? {
        screenGeneration: 3,
        state: "running",
        providerRef: "sandbox-ref-1",
        homeKey: "home-1",
        controlHolder: "none",
        controlLeaseId: null as string | null,
        controlLeaseExpiresAt: null as Date | null,
        controlBotId: null as string | null,
        updatedAt: new Date("2026-01-01T00:00:00Z"),
        ...selected,
      }
    : null;
  const row = {
    id: "bot-1",
    spaceId: actor.spaceId,
    userId: options.owner ?? actor.userId,
    archivedAt: null,
    conversationMode: "shared",
    access: "space",
    spaceRole: options.spaceRole === undefined ? "editor" : options.spaceRole,
    computerSwitching: options.computerSwitching ?? false,
    computerId: options.computerId === undefined ? (computer?.id ?? null) : options.computerId,
    computer,
    localResources: options.localResources ?? null,
    screenGeneration: 2,
    thread: { id: "thread-1" },
    members: [],
  };
  const botUpdateMany = vi.fn().mockResolvedValue({ count: options.updateCount ?? 1 });
  const computerUpdateMany = vi.fn().mockResolvedValue({ count: 0 });
  const deploymentSettings = {
    findUnique: vi.fn(async () =>
      options.deployment === null || options.deployment === undefined
        ? null
        : { localResources: options.deployment },
    ),
  };
  const prisma = {
    spaceMember: { findUnique: vi.fn(async () => null) },
    bot: {
      findFirst: vi.fn(async (args: { where: { computerId?: string } }) =>
        args.where.computerId !== undefined
          ? args.where.computerId === row.computerId
            ? { id: row.id, localResources: row.localResources }
            : null
          : row,
      ),
      updateMany: botUpdateMany,
    },
    deploymentSettings,
    computer: {
      updateMany: computerUpdateMany,
      findUnique: vi.fn(async () => null),
    },
    computerExecutionLease: { findUnique: vi.fn(async () => null) },
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(async () => [{ ...row, spaceRole: options.lockedSpaceRole ?? row.spaceRole }]),
    $transaction: vi.fn(async (work: (tx: unknown) => unknown) => work(prisma)),
  } as unknown as PrismaClient;
  const publishSpaceChange = vi.fn(async () => {});
  const enqueue = vi.fn(async () => undefined);
  const deps = {
    prisma,
    sandbox: {
      describe: () => ({
        id: computer?.kind ?? "local-vm",
        capabilities: { localSizing: options.localSizing },
      }),
      connectScreen: options.connectScreen,
    },
    events: {
      publishSpaceChange,
      append: vi.fn(async () => undefined),
    },
    jobs: { enqueue, cancel: vi.fn(async () => undefined) },
    env: {
      defaultProvider: "fake",
      defaultModel: "fake-model",
      webOrigin: "http://127.0.0.1:5173",
      screenProxySecret: "fake-test-secret",
      sandboxProvider: computer?.kind ?? "local-vm",
      desktopHostChoiceEnabled: options.desktopHostChoiceEnabled ?? true,
    },
    dataDir: "/tmp/rakazo-router-test",
  } as unknown as RouterDeps;
  const handler = appHandler(deps);
  const call = async (procedure: string, json: Record<string, unknown> = {}) => {
    const response = await handle(
      handler,
      new Request(`http://127.0.0.1/rpc/computer/${procedure}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { botId: "bot-1", ...json } }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return { status: response.status, body: await response.json() };
  };
  const callScreenUrl = async () => {
    const response = await handle(
      handler,
      new Request("http://127.0.0.1/rpc/computer/screenUrl", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { botId: "bot-1" } }),
      }),
      { prefix: "/rpc", context: { actor } },
    );
    return { status: response.status, body: await response.json() };
  };
  return {
    call,
    callScreenUrl,
    botUpdateMany,
    computerUpdateMany,
    deploymentSettings,
    publishSpaceChange,
    enqueue,
  };
}

const hostSizing = { memoryGb: 8, cpus: 3 } satisfies LocalComputerSizing;
const hostResources: LocalComputerResources = {
  memoryGb: 8,
  cpus: 3,
  screenTimeoutSeconds: 60,
  autoRecovery: false,
};

describe("computer local resources RPC", () => {
  it("reads deployment defaults and a dedicated bot's override", async () => {
    const f = fixture({
      deployment: defaultResources,
      localResources: customResources,
    });
    await expect(f.call("localResources")).resolves.toEqual({
      status: 200,
      body: { json: { defaults: defaultResources, override: customResources } },
    });
  });

  it("reads deployment defaults with the host provider's custom sizing", async () => {
    const f = fixture({
      deployment: hostResources,
      localSizing: hostSizing,
    });
    await expect(f.call("localResources")).resolves.toEqual({
      status: 200,
      body: { json: { defaults: hostResources, override: null } },
    });
  });

  it("saves another bot resource setting while keeping the host provider sizing", async () => {
    const resources: LocalComputerResources = {
      ...hostResources,
      screenTimeoutSeconds: 120,
      autoRecovery: true,
    };
    const f = fixture({ deployment: hostResources, localSizing: hostSizing });
    await expect(f.call("setLocalResources", { resources })).resolves.toEqual({
      status: 200,
      body: { json: { ok: true } },
    });
    expect(f.botUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { localResources: resources } }),
    );
    expect(f.publishSpaceChange.mock.calls).toEqual([
      [actor.spaceId, "localResources"],
      [deploymentModelChangesScope, "computerUpdates"],
    ]);
  });

  it("refuses bot resources that are neither presets nor the host provider defaults", async () => {
    const f = fixture({ localSizing: hostSizing });
    for (const resources of [
      { memoryGb: 3, cpus: 2, screenTimeoutSeconds: 30, autoRecovery: true },
      { memoryGb: 8, cpus: 5, screenTimeoutSeconds: 30, autoRecovery: true },
    ]) {
      const result = await f.call("setLocalResources", { resources });
      expect(result.status).toBe(400);
      expect(result.body).toMatchObject({
        json: { code: "BAD_REQUEST", message: expect.stringMatching(/not supported/i) },
      });
    }
    expect(f.botUpdateMany).not.toHaveBeenCalled();
    expect(f.publishSpaceChange).not.toHaveBeenCalled();
  });

  it.each<{ name: string; options: FixtureOptions }>([
    { name: "not on the desktop stack", options: { desktopHostChoiceEnabled: false } },
    {
      name: "an unsupported provider",
      options: { computer: { id: "computer-1", scope: "dedicated", kind: "docker" } },
    },
    {
      name: "a team computer",
      options: { computer: { id: "computer-1", scope: "team", kind: "local-vm" } },
    },
    { name: "no assigned computer", options: { computer: null } },
    { name: "a pending computer switch", options: { computerSwitching: true } },
    { name: "a computer assigned to someone else", options: { computerId: "computer-2" } },
  ])("returns null when unavailable: $name", async ({ options }) => {
    const f = fixture(options);
    await expect(f.call("localResources")).resolves.toEqual({
      status: 200,
      body: { json: null },
    });
    expect(f.botUpdateMany).not.toHaveBeenCalled();
    expect(f.deploymentSettings.findUnique).not.toHaveBeenCalled();
  });

  it("rejects reads and writes from someone who cannot edit the bot's settings", async () => {
    const f = fixture({ owner: "another-user", spaceRole: "user" });
    for (const [procedure, json] of [
      ["localResources", {}],
      ["setLocalResources", { resources: customResources }],
    ] as const) {
      const result = await f.call(procedure, json);
      expect(result.status, procedure).toBe(403);
      expect(result.body, procedure).toMatchObject({
        json: { code: "FORBIDDEN" },
      });
    }
    expect(f.botUpdateMany).not.toHaveBeenCalled();
    expect(f.publishSpaceChange).not.toHaveBeenCalled();
  });

  it("saves a per-bot override atomically", async () => {
    const f = fixture({ deployment: defaultResources });
    await expect(f.call("setLocalResources", { resources: customResources })).resolves.toEqual({
      status: 200,
      body: { json: { ok: true } },
    });
    expect(f.botUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "bot-1",
        spaceId: actor.spaceId,
        archivedAt: null,
        computerId: "computer-1",
        computerSwitching: false,
        computer: { id: "computer-1", scope: "dedicated", kind: "local-vm" },
      },
      data: { localResources: customResources },
    });
    expect(f.publishSpaceChange.mock.calls).toEqual([
      [actor.spaceId, "localResources"],
      [deploymentModelChangesScope, "computerUpdates"],
    ]);
  });

  it("resets a per-bot override to null", async () => {
    const f = fixture();
    await expect(f.call("setLocalResources", { resources: null })).resolves.toEqual({
      status: 200,
      body: { json: { ok: true } },
    });
    expect(f.botUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { localResources: Prisma.DbNull },
      }),
    );
    expect(f.publishSpaceChange.mock.calls).toEqual([
      [actor.spaceId, "localResources"],
      [deploymentModelChangesScope, "computerUpdates"],
    ]);
  });

  it.each<{ name: string; options: FixtureOptions; status: number; message: RegExp }>([
    {
      name: "the desktop stack is off",
      options: { desktopHostChoiceEnabled: false },
      status: 403,
      message: /unavailable/i,
    },
    {
      name: "the computer is shared",
      options: { computer: { id: "computer-1", scope: "team", kind: "local-vm" } },
      status: 400,
      message: /own computer/i,
    },
    {
      name: "the provider lacks local resources",
      options: { computer: { id: "computer-1", scope: "dedicated", kind: "docker" } },
      status: 400,
      message: /does not support/i,
    },
    {
      name: "the computer is switching",
      options: { computerSwitching: true },
      status: 409,
      message: /switch/i,
    },
  ])("refuses to save when $name", async ({ options, status, message }) => {
    const f = fixture(options);
    const result = await f.call("setLocalResources", { resources: customResources });
    expect(result.status).toBe(status);
    expect(result.body).toMatchObject({
      json: { message: expect.stringMatching(message) },
    });
    expect(f.botUpdateMany).not.toHaveBeenCalled();
    expect(f.publishSpaceChange).not.toHaveBeenCalled();
  });

  it("refuses a save when edit access is removed after the first check", async () => {
    const f = fixture({ owner: "another-user", lockedSpaceRole: "user" });
    const result = await f.call("setLocalResources", { resources: customResources });
    expect(result.status).toBe(403);
    expect(f.botUpdateMany).not.toHaveBeenCalled();
    expect(f.publishSpaceChange).not.toHaveBeenCalled();
  });

  it("refuses a save that raced a computer switch", async () => {
    const f = fixture({ updateCount: 0 });
    const result = await f.call("setLocalResources", { resources: customResources });
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({
      json: { message: expect.stringMatching(/changed/i) },
    });
    expect(f.publishSpaceChange).not.toHaveBeenCalled();
  });
});

describe("local computer screen timeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("times out a capable provider's screen using the bot's effective timeout", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const screen = deferred<{ url: string }>();
    const connectScreen = vi.fn(
      (_ref: unknown, _request: unknown, context: { signal: AbortSignal }) => {
        signal = context.signal;
        return screen.promise;
      },
    );
    const f = fixture({
      deployment: defaultResources,
      localResources: customResources,
      connectScreen,
    });
    const pending = f.callScreenUrl();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(connectScreen).toHaveBeenCalledOnce();
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({
      json: {
        code: "CONFLICT",
        message: expect.stringContaining("15 seconds"),
      },
    });
    expect(signal?.aborted).toBe(true);
    expect(f.computerUpdateMany).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
    screen.resolve({ url: "https://screen.example/vnc.html" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.computerUpdateMany).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
  });

  it("inherits the deployment timeout with a non-preset provider CPU count", async () => {
    vi.useFakeTimers();
    const screen = deferred<{ url: string }>();
    const connectScreen = vi.fn(() => screen.promise);
    const f = fixture({
      deployment: hostResources,
      localSizing: hostSizing,
      localResources: null,
      connectScreen,
    });
    const pending = f.callScreenUrl();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(connectScreen).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({
      json: { message: expect.stringContaining("60 seconds") },
    });
  });

  it("returns the effective local timeout and clears its deadline once the screen connects", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const connectScreen = vi.fn(
      async (_ref: unknown, _request: unknown, context: { signal: AbortSignal }) => {
        signal = context.signal;
        return { url: "https://screen.example/vnc.html" };
      },
    );
    const f = fixture({
      deployment: defaultResources,
      localResources: customResources,
      connectScreen,
    });
    const result = await f.callScreenUrl();
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      json: {
        screenTimeoutSeconds: customResources.screenTimeoutSeconds,
        url: expect.any(String),
      },
    });
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(signal?.aborted).toBe(false);
    expect(f.enqueue).toHaveBeenCalledOnce();
    expect(f.computerUpdateMany).not.toHaveBeenCalled();
  });

  it("leaves other providers without a local screen deadline or timeout", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const screen = deferred<{ url: string }>();
    const connectScreen = vi.fn(
      (_ref: unknown, _request: unknown, context: { signal: AbortSignal }) => {
        signal = context.signal;
        return screen.promise;
      },
    );
    const f = fixture({
      computer: { id: "computer-1", scope: "dedicated", kind: "e2b" },
      deployment: customResources,
      connectScreen,
    });
    const pending = f.callScreenUrl();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(connectScreen).toHaveBeenCalledOnce();
    expect(signal?.aborted).toBe(false);
    expect(f.deploymentSettings.findUnique).not.toHaveBeenCalled();
    screen.resolve({ url: "https://screen.example/vnc.html" });
    const result = await pending;
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ json: { url: expect.any(String) } });
    expect(result.body.json).not.toHaveProperty("screenTimeoutSeconds");
    expect(f.enqueue).toHaveBeenCalledOnce();
    expect(f.computerUpdateMany).not.toHaveBeenCalled();
  });
});
