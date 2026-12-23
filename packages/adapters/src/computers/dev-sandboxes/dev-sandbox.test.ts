import type { AdapterContext, BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import { DEV_SANDBOX_IDLE_TTL_SECONDS, devSandboxTemplateDeleteJobKey } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { BoatSandboxProvider } from "../../providers/computer/boat/boat-sandbox.js";
import { FakeBoatApi } from "../../providers/computer/boat/boat-sandbox.test-support.js";
import { FakeSandboxProvider } from "../../providers/computer/fake/fake-sandbox.js";
import { selectBuiltinToolsForRun } from "../../runs/tools/run-tool-selection.js";
import { isDeferredTool } from "../../tools/builtin-tool-bridge.js";
import { ConfiguredSandbox } from "../sandbox/configured-sandbox.js";
import { sandboxHourlyCostMicros } from "../sandbox/sandbox-allowance.js";
import { SandboxConnectionRequiredError } from "../sandbox/sandbox-errors.js";
import { DEV_SANDBOX_TOOL } from "./dev-sandbox.tool-definition.js";
import { cleanupDevSandbox, deleteDevSandboxTemplateSnapshot } from "./dev-sandbox-cleanup.js";
import {
  createDevSandboxForBot,
  DEV_SANDBOX_SPACE_CAP,
  deleteDevSandboxForBot,
  deleteDevSandboxTemplate,
  execInDevSandbox,
  listDevSandboxes,
  saveDevSandboxTemplate,
} from "./dev-sandbox-service.js";

function adapterContext(overrides: Partial<AdapterContext> = {}): AdapterContext {
  return {
    operationId: "op-1",
    traceId: "trace-1",
    spaceId: "space-1",
    userId: "user-1",
    botId: "bot-a",
    signal: new AbortController().signal,
    ...overrides,
  };
}

interface StoredSandbox {
  id: string;
  spaceId: string;
  botId: string;
  userId: string;
  threadId: string | null;
  name: string | null;
  templateId: string | null;
  kind: string;
  providerRef: string | null;
  size: string;
  ownConnection: boolean;
  connectionUserId: string | null;
  state: string;
  activeOperations: number;
  claimGeneration: number;
  busyUntil: Date | null;
  runningSince: Date | null;
  lastUsedAt: Date;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredTemplate {
  id: string;
  spaceId: string;
  createdByBotId: string | null;
  createdByUserId: string | null;
  name: string;
  description: string | null;
  kind: string;
  providerRef: string;
  ownConnection: boolean;
  connectionUserId: string | null;
  defaultSize: string;
  createdAt: Date;
  updatedAt: Date;
}

function createInMemoryHarness(opts?: { maxPlanSize?: "standard" | "large" | "xlarge" }) {
  const sandboxes = new Map<string, StoredSandbox>();
  const templates = new Map<string, StoredTemplate>();
  const runs: Array<{ computerId: string; endedAt: Date | null; endReason: string | null }> = [];
  const queuedJobs: BackgroundJob[] = [];
  const cancelledKeys: string[] = [];
  let seq = 0;

  const jobs: JobPublisher = {
    enqueue: vi.fn(async (job) => {
      queuedJobs.push(job);
    }),
    enqueueIn: vi.fn(async (_tx, job) => {
      queuedJobs.push(job);
    }),
    enqueueManyIn: vi.fn(async (_tx, batch) => {
      queuedJobs.push(...batch);
    }),
    cancel: vi.fn(async (key) => {
      cancelledKeys.push(key);
    }),
    cancelIn: vi.fn(async (_tx, key) => {
      cancelledKeys.push(key);
    }),
    close: vi.fn(async () => undefined),
  };

  const matchSandbox = (row: StoredSandbox, where: Record<string, unknown> | undefined) => {
    if (!where) return true;
    for (const [k, v] of Object.entries(where)) {
      if (v === undefined) continue;
      const actual = row[k as keyof StoredSandbox];
      if (v && typeof v === "object" && "in" in v) {
        if (!(v as { in: unknown[] }).in.includes(actual)) return false;
      } else if (v && typeof v === "object" && "gt" in v) {
        if (typeof actual !== "number" || actual <= (v as { gt: number }).gt) return false;
      } else if (v && typeof v === "object" && "not" in v) {
        if (actual === (v as { not: unknown }).not) return false;
      } else if (actual !== v) {
        return false;
      }
    }
    return true;
  };

  const applySandboxData = (row: StoredSandbox, data: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      if (k === "activeOperations" && v && typeof v === "object") {
        if ("increment" in v) row.activeOperations += (v as { increment: number }).increment;
        if ("decrement" in v) row.activeOperations -= (v as { decrement: number }).decrement;
      } else {
        (row as unknown as Record<string, unknown>)[k] = v;
      }
    }
    row.updatedAt = new Date();
  };

  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      if (sql.includes("clock_timestamp()")) return [{ now: new Date() }];
      if (sql.includes('FROM "dev_sandboxes"')) {
        const id = String(values[0]);
        const row = sandboxes.get(id);
        if (!row) return [];
        if (sql.includes('"spaceId" =')) {
          const [, spaceId, botId, userId] = values as string[];
          if (row.spaceId !== spaceId || row.botId !== botId || row.userId !== userId) return [];
        }
        if (sql.includes("state = 'active'") && row.state !== "active") return [];
        if (
          sql.includes("state IN ('provisioning', 'active')") &&
          row.state !== "provisioning" &&
          row.state !== "active"
        ) {
          return [];
        }
        return [{ ...row }];
      }
      if (sql.includes('FROM "dev_sandbox_templates"')) {
        const [spaceId, name] = values as string[];
        const found = [...templates.values()].find((t) => t.spaceId === spaceId && t.name === name);
        return found ? [{ ...found }] : [];
      }
      return [{ id: values[0] }];
    }),
    $executeRaw: vi.fn(async () => 0),
    space: {
      findUnique: vi.fn(async () => ({
        organizationId: "org-1",
        organization: opts?.maxPlanSize
          ? {
              modelCredits: { mode: "byok" },
              billing: {
                status: "active",
                byokTier:
                  opts.maxPlanSize === "xlarge"
                    ? "ultra"
                    : opts.maxPlanSize === "large"
                      ? "max"
                      : "standard",
                byokPriceCents: 2000,
              },
            }
          : null,
      })),
    },
    organization: {
      findUnique: vi.fn(async () => null),
    },
    computerRun: {
      createMany: vi.fn(async ({ data }: { data: Array<{ computerId: string }> }) => {
        for (const item of data) {
          runs.push({ computerId: item.computerId, endedAt: null, endReason: null });
        }
        return { count: data.length };
      }),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { computerId?: string };
          data: { endedAt?: Date; endReason?: string };
        }) => {
          let count = 0;
          for (const r of runs) {
            if ((!where.computerId || r.computerId === where.computerId) && r.endedAt === null) {
              if (data.endedAt) r.endedAt = data.endedAt;
              if (data.endReason) r.endReason = data.endReason;
              count++;
            }
          }
          return { count };
        },
      ),
    },
    devSandbox: {
      count: vi.fn(async ({ where }: { where?: Record<string, unknown> }) => {
        return [...sandboxes.values()].filter((r) => matchSandbox(r, where)).length;
      }),
      create: vi.fn(async ({ data }: { data: Partial<StoredSandbox> }) => {
        const id = `dev-sb-${++seq}`;
        const now = new Date();
        const row: StoredSandbox = {
          id,
          spaceId: data.spaceId!,
          botId: data.botId!,
          userId: data.userId!,
          threadId: data.threadId ?? null,
          name: data.name ?? null,
          templateId: data.templateId ?? null,
          kind: data.kind!,
          providerRef: data.providerRef ?? null,
          size: data.size ?? "small",
          ownConnection: data.ownConnection ?? false,
          connectionUserId: data.connectionUserId ?? null,
          state: data.state ?? "provisioning",
          activeOperations: data.activeOperations ?? 0,
          claimGeneration: data.claimGeneration ?? 0,
          busyUntil: data.busyUntil ?? null,
          runningSince: data.runningSince ?? null,
          lastUsedAt: data.lastUsedAt ?? now,
          expiresAt: data.expiresAt ?? now,
          createdAt: now,
          updatedAt: now,
        };
        sandboxes.set(id, row);
        return { ...row };
      }),
      findFirst: vi.fn(async ({ where }: { where?: Record<string, unknown> }) => {
        const found = [...sandboxes.values()].find((r) => matchSandbox(r, where));
        return found ? { ...found } : null;
      }),
      findMany: vi.fn(async ({ where }: { where?: Record<string, unknown> }) => {
        return [...sandboxes.values()]
          .filter((r) => matchSandbox(r, where))
          .map((r) => ({
            ...r,
            template: r.templateId
              ? { name: [...templates.values()].find((t) => t.id === r.templateId)?.name ?? "" }
              : null,
          }));
      }),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = sandboxes.get(where.id)!;
          applySandboxData(row, data);
          return { ...row };
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where?: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          let count = 0;
          for (const row of sandboxes.values()) {
            if (matchSandbox(row, where)) {
              applySandboxData(row, data);
              count++;
            }
          }
          return { count };
        },
      ),
    },
    devSandboxTemplate: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where:
            | { spaceId_name: { spaceId: string; name: string } }
            | { kind_providerRef: { kind: string; providerRef: string } };
        }) => {
          if ("kind_providerRef" in where)
            return (
              [...templates.values()].find(
                (t) =>
                  t.kind === where.kind_providerRef.kind &&
                  t.providerRef === where.kind_providerRef.providerRef,
              ) ?? null
            );
          const found = [...templates.values()].find(
            (t) => t.spaceId === where.spaceId_name.spaceId && t.name === where.spaceId_name.name,
          );
          return found ? { ...found } : null;
        },
      ),
      findMany: vi.fn(async ({ where }: { where?: Record<string, unknown> }) => {
        return [...templates.values()].filter((t) => {
          if (!where) return true;
          for (const [k, v] of Object.entries(where)) {
            if (v !== undefined && t[k as keyof StoredTemplate] !== v) return false;
          }
          return true;
        });
      }),
      create: vi.fn(async ({ data }: { data: Partial<StoredTemplate> }) => {
        const id = `dev-tpl-${++seq}`;
        const now = new Date();
        const row: StoredTemplate = {
          id,
          spaceId: data.spaceId!,
          createdByBotId: data.createdByBotId ?? null,
          createdByUserId: data.createdByUserId ?? null,
          name: data.name!,
          description: data.description ?? null,
          kind: data.kind!,
          providerRef: data.providerRef!,
          ownConnection: data.ownConnection ?? false,
          connectionUserId: data.connectionUserId ?? null,
          defaultSize: data.defaultSize ?? "small",
          createdAt: now,
          updatedAt: now,
        };
        templates.set(id, row);
        return { ...row };
      }),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = templates.get(where.id)!;
          Object.assign(row, data, { updatedAt: new Date() });
          return { ...row };
        },
      ),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = templates.get(where.id)!;
        templates.delete(where.id);
        return row;
      }),
    },
  } as unknown as PrismaClient;

  return { prisma, jobs, sandboxes, templates, runs, queuedJobs, cancelledKeys };
}

describe("BoatSandboxProvider dev sandboxes", () => {
  it("creates blank dev sandboxes from Boat's stock image at small size with noEnv and preserves cwd on exec", async () => {
    const api = new FakeBoatApi();
    const createSpy = vi.spyOn(api, "create");
    const commandSpy = vi.spyOn(api, "command");
    const provider = new BoatSandboxProvider({ apiKey: "boat-key" }, api);

    const created = await provider.createDevSandbox(
      {
        botId: "bot-1",
        userId: "user-1",
        connectionUserId: null,
        size: "small",
        ttlSeconds: DEV_SANDBOX_IDLE_TTL_SECONDS,
      },
      adapterContext(),
    );

    expect(created.kind).toBe("boat");
    expect(created.size).toBe("small");
    expect(createSpy).toHaveBeenCalledWith(
      {
        idempotencyKey: expect.any(String),
        createSandboxRequest: expect.objectContaining({
          type: "small",
          noEnv: true,
          ttlSeconds: DEV_SANDBOX_IDLE_TTL_SECONDS,
        }),
      },
      expect.anything(),
    );
    expect(createSpy.mock.calls[0]?.[0]?.createSandboxRequest?.from).toBeUndefined();

    const ref = { id: "dev-1", ...created };
    const events = [];
    for await (const event of provider.execDevSandbox(
      ref,
      { command: "pwd", cwd: "/tmp/work", ttlSeconds: DEV_SANDBOX_IDLE_TTL_SECONDS },
      adapterContext(),
    )) {
      events.push(event);
    }
    expect(commandSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sandboxId: created.providerRef,
        commandRequest: expect.objectContaining({ cwd: "/tmp/work" }),
      }),
      expect.anything(),
    );
    expect(events.some((e) => e.type === "exit" && e.code === 0)).toBe(true);

    await provider.saveDevTemplate(ref, "rz-tpl-abc123", adapterContext());
    expect(api.savedSnapshots.get("rz-tpl-abc123")?.status).toBe("ready");

    await provider.deleteDevTemplate(
      { kind: "boat", templateRef: "rz-tpl-abc123", ownConnection: false, connectionUserId: null },
      new AbortController().signal,
    );
    expect(api.savedSnapshots.has("rz-tpl-abc123")).toBe(false);
    // Deleting a missing snapshot is idempotent (ignores 404).
    await expect(
      provider.deleteDevTemplate(
        {
          kind: "boat",
          templateRef: "rz-tpl-abc123",
          ownConnection: false,
          connectionUserId: null,
        },
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
  });
});

describe("ConfiguredSandbox dev sandbox routing", () => {
  it("routes own-connection dev sandboxes strictly by connectionUserId and fails closed when removed", async () => {
    const deployment = new FakeSandboxProvider();
    const userProvider = new FakeSandboxProvider();
    let userConnected = true;

    const configured = new ConfiguredSandbox(
      deployment,
      async () => ({ provider: "default", settings: null }),
      {
        loadOwnUser: async (userId) =>
          userId === "user-own" && userConnected
            ? { provider: "boat", values: { apiKey: "user-boat-key" } }
            : null,
        createProvider: async () => userProvider,
      },
    );

    const conn = await configured.resolveDevSandboxConnection("user-own");
    expect(conn).toEqual({ kind: "fake", ownConnection: true, connectionUserId: "user-own" });

    const created = await configured.createDevSandbox(
      {
        botId: "bot-1",
        userId: "user-own",
        connectionUserId: "user-own",
        size: "small",
        ttlSeconds: 900,
      },
      adapterContext({ userId: "user-own" }),
    );
    expect(created.ownConnection).toBe(true);
    expect(created.connectionUserId).toBe("user-own");
    expect(userProvider.devSandboxes.has(created.providerRef)).toBe(true);
    expect(deployment.devSandboxes.has(created.providerRef)).toBe(false);

    // Once disconnected, routing fails closed and never falls back to deployment credentials.
    userConnected = false;
    await configured.refresh();
    await expect(
      configured.deleteDevSandbox(
        { id: "sb-1", ...created, kind: "boat" },
        new AbortController().signal,
      ),
    ).rejects.toThrow(SandboxConnectionRequiredError);
  });
});

describe("dev sandbox service, templates, billing and cleanup", () => {
  it("enforces cross-bot ownership, explicit template replacement, and atomic snapshot cleanup", async () => {
    const harness = createInMemoryHarness();
    const sandbox = new FakeSandboxProvider();
    const deps = { prisma: harness.prisma, sandbox, jobs: harness.jobs };
    const botA = { spaceId: "space-1", botId: "bot-a", userId: "user-1" };
    const botB = { spaceId: "space-1", botId: "bot-b", userId: "user-1" };

    const created = await createDevSandboxForBot(deps, botA, { name: "pr-1" }, adapterContext());
    expect(created.size).toBe("small");
    expect(harness.runs).toHaveLength(1);

    const execResult = await execInDevSandbox(
      deps,
      botA,
      { sandboxId: created.sandboxId, command: "echo hi" },
      adapterContext(),
    );
    expect(execResult).toMatchObject({
      sandboxId: created.sandboxId,
      exitCode: 0,
      timedOut: false,
      stdout: "dev:echo hi\n",
    });

    // Bot B cannot exec or delete Bot A's sandbox.
    await expect(
      execInDevSandbox(
        deps,
        botB,
        { sandboxId: created.sandboxId, command: "ls" },
        adapterContext(),
      ),
    ).rejects.toThrow(/not found/);
    await expect(
      deleteDevSandboxForBot(deps, botB, created.sandboxId, new AbortController().signal),
    ).rejects.toThrow(/not found/);

    // Another member using the same bot cannot list, exec, or delete user-1's sandbox.
    const sameBotOtherUser = { spaceId: "space-1", botId: "bot-a", userId: "user-2" };
    expect((await listDevSandboxes(deps, sameBotOtherUser)).sandboxes).toHaveLength(0);
    await expect(
      execInDevSandbox(
        deps,
        sameBotOtherUser,
        { sandboxId: created.sandboxId, command: "ls" },
        adapterContext({ userId: "user-2" }),
      ),
    ).rejects.toThrow(/not found/);

    // Bot A saves a template.
    const saved = await saveDevSandboxTemplate(
      deps,
      botA,
      { sandboxId: created.sandboxId, name: "repo-dev", description: "Repo with deps" },
      adapterContext(),
    );
    expect(saved).toMatchObject({ name: "repo-dev", defaultSize: "small", replaced: false });
    const firstProviderRef = [...sandbox.devTemplates.keys()][0]!;

    // A refused overwrite cannot extend retention.
    const source = harness.sandboxes.get(created.sandboxId)!;
    source.expiresAt = new Date(Date.now() + 60_000);
    const expiry = source.expiresAt;
    await expect(
      saveDevSandboxTemplate(
        deps,
        botA,
        { sandboxId: created.sandboxId, name: "repo-dev" },
        adapterContext(),
      ),
    ).rejects.toThrow(/replace: true/);
    expect(source.expiresAt).toEqual(expiry);

    // Bot B cannot replace or delete Bot A's template, but CAN boot a sandbox from it.
    await expect(
      deleteDevSandboxTemplate(deps, botB, "repo-dev", new AbortController().signal),
    ).rejects.toThrow(/not owned by this bot/);

    const fromTpl = await createDevSandboxForBot(
      deps,
      botB,
      { template: "repo-dev" },
      adapterContext({ botId: "bot-b" }),
    );
    expect(fromTpl.template).toBe("repo-dev");

    // Explicit replace atomically swaps providerRef and deletes the old snapshot.
    const replaced = await saveDevSandboxTemplate(
      deps,
      botA,
      { sandboxId: created.sandboxId, name: "repo-dev", replace: true, defaultSize: "standard" },
      adapterContext(),
    );
    expect(replaced.replaced).toBe(true);
    expect(sandbox.devTemplates.has(firstProviderRef)).toBe(false);
    expect(harness.cancelledKeys).toContain(
      devSandboxTemplateDeleteJobKey("fake", firstProviderRef),
    );

    const listed = await listDevSandboxes(deps, botA);
    expect(listed.sandboxes).toHaveLength(1);
    expect(listed.templates[0]).toMatchObject({ name: "repo-dev", defaultSize: "standard" });

    vi.spyOn(sandbox, "resolveDevSandboxConnection").mockResolvedValue(null);
    const disconnected = await listDevSandboxes(deps, botA);
    expect(disconnected.sandboxes).toHaveLength(1);
    expect(disconnected.templates).toEqual([]);
  });

  it("leaves idle time and cleanup unchanged after a rejected command or template save", async () => {
    const plan: { maxPlanSize: "xlarge" | "standard" } = { maxPlanSize: "xlarge" };
    const harness = createInMemoryHarness(plan);
    const deps = { prisma: harness.prisma, sandbox: new FakeSandboxProvider(), jobs: harness.jobs };
    const scope = { spaceId: "space-1", botId: "bot-a", userId: "user-1" };
    const { sandboxId } = await createDevSandboxForBot(
      deps,
      scope,
      { size: "xlarge" },
      adapterContext(),
    );
    const row = harness.sandboxes.get(sandboxId)!;
    row.lastUsedAt = new Date(Date.now() - 3600000);
    row.runningSince = row.lastUsedAt;
    const before = { ...row };
    plan.maxPlanSize = "standard";
    await expect(
      execInDevSandbox(deps, scope, { sandboxId, command: "pwd" }, adapterContext()),
    ).rejects.toThrow(/not available/);
    await expect(
      saveDevSandboxTemplate(deps, scope, { sandboxId, name: "test" }, adapterContext()),
    ).rejects.toThrow(/not available/);
    expect(row).toEqual(before);
    plan.maxPlanSize = "xlarge";
    await execInDevSandbox(deps, scope, { sandboxId, command: "pwd" }, adapterContext());
    expect(harness.runs).toHaveLength(2);
  });

  it("enforces Space capacity cap, plan size limits, and small-size billing", async () => {
    const harness = createInMemoryHarness({ maxPlanSize: "standard" });
    const sandbox = new FakeSandboxProvider();
    const deps = { prisma: harness.prisma, sandbox, jobs: harness.jobs };
    const scope = { spaceId: "space-1", botId: "bot-a", userId: "user-1" };

    // Small size bills at half of standard (25,000 micros/hr).
    const billingSandbox = Object.assign(new FakeSandboxProvider(), {
      billsWhileRunning: () => true,
    });
    expect(sandboxHourlyCostMicros(billingSandbox, { kind: "boat", size: "small" })).toBe(25_000);
    expect(sandboxHourlyCostMicros(billingSandbox, { kind: "boat", size: "standard" })).toBe(
      50_000,
    );

    // Plan size cap refuses xlarge on standard plan.
    await expect(
      createDevSandboxForBot(deps, scope, { size: "xlarge" }, adapterContext()),
    ).rejects.toThrow(/not available on this organization's plan/);

    // Fill capacity up to DEV_SANDBOX_SPACE_CAP.
    for (let i = 0; i < DEV_SANDBOX_SPACE_CAP; i++) {
      await createDevSandboxForBot(deps, scope, {}, adapterContext());
    }
    await expect(createDevSandboxForBot(deps, scope, {}, adapterContext())).rejects.toThrow(
      new RegExp(`${DEV_SANDBOX_SPACE_CAP} active dev sandboxes`),
    );
  });

  it.each([true, false])(
    "meters an overlapping command past the idle cutoff (live claim: %s)",
    async (live) => {
      const harness = createInMemoryHarness();
      const deps = {
        prisma: harness.prisma,
        sandbox: new FakeSandboxProvider(),
        jobs: harness.jobs,
      };
      const scope = { spaceId: "space-1", botId: "bot-a", userId: "user-1" };
      const { sandboxId } = await createDevSandboxForBot(deps, scope, {}, adapterContext());
      const row = harness.sandboxes.get(sandboxId)!;
      const started = new Date(Date.now() - (DEV_SANDBOX_IDLE_TTL_SECONDS + 60) * 1000);
      row.runningSince = started;
      row.lastUsedAt = started;
      row.activeOperations = 1;
      row.busyUntil = new Date(Date.now() + (live ? 60_000 : -60_000));

      await execInDevSandbox(deps, scope, { sandboxId, command: "pwd" }, adapterContext());
      expect(harness.runs).toHaveLength(live ? 1 : 2);
      expect(harness.runs[0]?.endedAt).toEqual(
        live ? null : new Date(started.getTime() + DEV_SANDBOX_IDLE_TTL_SECONDS * 1000),
      );
      expect(row.activeOperations).toBe(live ? 1 : 0);
    },
  );

  it.for(["delete", "replace"])("does not undo a concurrent template %s", async (action) => {
    const harness = createInMemoryHarness();
    const sandbox = new FakeSandboxProvider();
    const deps = { prisma: harness.prisma, sandbox, jobs: harness.jobs };
    const scope = { spaceId: "space-1", botId: "bot-a", userId: "user-1" };
    const { sandboxId } = await createDevSandboxForBot(deps, scope, {}, adapterContext());
    const input = { sandboxId, name: "dependencies", replace: true };
    const publish = () => saveDevSandboxTemplate(deps, scope, input, adapterContext());
    await publish();
    const save = sandbox.saveDevTemplate.bind(sandbox);
    let winner: string | undefined;
    let cleanupKey: string | undefined;
    vi.spyOn(sandbox, "saveDevTemplate").mockImplementationOnce(async (ref, candidate) => {
      await save(ref, candidate);
      cleanupKey = devSandboxTemplateDeleteJobKey(ref.kind, candidate);
      if (action === "delete") {
        await deleteDevSandboxTemplate(deps, scope, input.name, adapterContext().signal);
      } else {
        await publish();
        winner = [...harness.templates.values()][0]!.providerRef;
      }
    });
    await expect(publish()).rejects.toThrow(/changed/);
    expect([...harness.templates.values()].map((t) => t.providerRef)).toEqual(
      winner ? [winner] : [],
    );
    if (winner) expect(sandbox.devTemplates.has(winner)).toBe(true);
    expect(cleanupKey).toBeDefined();
    expect(harness.queuedJobs.map((job) => job.replaceKey)).toContain(cleanupKey);
    expect(harness.cancelledKeys).not.toContain(cleanupKey);
  });

  it.for([true, false])(
    "keeps the last usable template and releases only its own slot (overlap: %s)",
    async (overlap, { onTestFinished }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const harness = createInMemoryHarness();
      const sandbox = new FakeSandboxProvider();
      const deps = { prisma: harness.prisma, sandbox, jobs: harness.jobs };
      const scope = { spaceId: "space-1", botId: "bot-a", userId: "user-1" };
      const { sandboxId } = await createDevSandboxForBot(deps, scope, {}, adapterContext());
      const input = { sandboxId, name: "dependencies" };
      await saveDevSandboxTemplate(deps, scope, input, adapterContext());
      const original = [...sandbox.devTemplates.keys()][0]!;
      const template = [...harness.templates.values()][0]!;
      await deleteDevSandboxTemplateSnapshot(deps, { ...template, templateRef: original });
      expect(sandbox.devTemplates.has(original)).toBe(true);
      const row = harness.sandboxes.get(sandboxId)!;
      const started = deferred();
      const finish = deferred();
      let command: Promise<unknown> | undefined;
      const exec = sandbox.execDevSandbox.bind(sandbox);
      vi.spyOn(sandbox, "execDevSandbox").mockImplementationOnce(async function* (ref, request) {
        started.resolve();
        await finish.promise;
        yield* exec(ref, request);
      });
      const save = sandbox.saveDevTemplate.bind(sandbox);
      vi.spyOn(sandbox, "saveDevTemplate").mockImplementationOnce(async (ref, templateRef) => {
        await save(ref, templateRef);
        const deadline = row.busyUntil!;
        if (!overlap) vi.setSystemTime(deadline.getTime() + 1);
        command = execInDevSandbox(
          deps,
          scope,
          { sandboxId, command: "pwd", timeoutSeconds: 3600 },
          adapterContext(),
        );
        await started.promise;
        if (overlap) vi.setSystemTime(deadline.getTime() + 1);
        await deleteDevSandboxTemplateSnapshot(deps, { ...ref, templateRef });
        expect(sandbox.devTemplates.has(templateRef)).toBe(false);
      });
      await expect(
        saveDevSandboxTemplate(deps, scope, { ...input, replace: true }, adapterContext()),
      ).rejects.toThrow(/expired/);
      expect(row.activeOperations).toBe(1);
      finish.resolve();
      await command;
      expect(row.activeOperations).toBe(0);
      expect(row.busyUntil).toBeNull();
      expect([...harness.templates.values()][0]?.providerRef).toBe(original);
      expect([...sandbox.devTemplates.keys()]).toEqual([original]);
    },
  );

  it("defers expiry cleanup while an operation is active and deletes once idle past expiresAt", async () => {
    const harness = createInMemoryHarness();
    const sandbox = new FakeSandboxProvider();
    const deps = { prisma: harness.prisma, sandbox, jobs: harness.jobs };
    const scope = { spaceId: "space-1", botId: "bot-a", userId: "user-1" };

    const created = await createDevSandboxForBot(deps, scope, {}, adapterContext());
    const row = harness.sandboxes.get(created.sandboxId)!;
    row.expiresAt = new Date(Date.now() - 60_000);
    row.activeOperations = 1;
    row.busyUntil = new Date(Date.now() + 60_000);

    // Unexpired operation claim defers cleanup.
    await cleanupDevSandbox(deps, created.sandboxId);
    expect(harness.sandboxes.get(created.sandboxId)?.state).toBe("active");
    expect(sandbox.devSandboxes.has(row.providerRef!)).toBe(true);

    // Once the claim expires (e.g. crashed worker), cleanup reaps the sandbox and closes the run.
    row.busyUntil = new Date(Date.now() - 1_000);
    await cleanupDevSandbox(deps, created.sandboxId);
    expect(harness.sandboxes.get(created.sandboxId)?.state).toBe("deleted");
    expect(sandbox.devSandboxes.has(row.providerRef!)).toBe(false);
    expect(harness.runs[0]?.endReason).toBe("idle");
  });
});

describe("sandbox tool selection", () => {
  const baseOptions = {
    graphicalToolsAllowed: false,
    groupId: null,
    trigger: "user",
    semanticMemoryEnabled: false,
    messagingChannelRun: false,
    computerAvailable: true,
    devSandboxesAvailable: true,
  };

  it("is deferred and offered only when devSandboxesAvailable is true on trusted runs", () => {
    expect(isDeferredTool(DEV_SANDBOX_TOOL)).toBe(true);
    expect(selectBuiltinToolsForRun(baseOptions).some((t) => t.name === DEV_SANDBOX_TOOL)).toBe(
      true,
    );
    expect(
      selectBuiltinToolsForRun({ ...baseOptions, devSandboxesAvailable: false }).some(
        (t) => t.name === DEV_SANDBOX_TOOL,
      ),
    ).toBe(false);
    expect(
      selectBuiltinToolsForRun({ ...baseOptions, computerAvailable: false }).some(
        (t) => t.name === DEV_SANDBOX_TOOL,
      ),
    ).toBe(false);
    expect(
      selectBuiltinToolsForRun({ ...baseOptions, messagingChannelRun: true }).some(
        (t) => t.name === DEV_SANDBOX_TOOL,
      ),
    ).toBe(false);
    expect(
      selectBuiltinToolsForRun({ ...baseOptions, trigger: "webhook" }).some(
        (t) => t.name === DEV_SANDBOX_TOOL,
      ),
    ).toBe(false);
    expect(
      selectBuiltinToolsForRun({ ...baseOptions, ownPromptOnly: true }).some(
        (t) => t.name === DEV_SANDBOX_TOOL,
      ),
    ).toBe(false);
  });
});
