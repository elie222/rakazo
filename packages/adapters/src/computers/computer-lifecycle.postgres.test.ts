import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AdapterContext, JobPublisher } from "@rakazo/adapter-kit";
import { WorkspaceSaveFailedError, WorkspaceTooLargeError } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { asSystem, createDb, Prisma, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FakeSandboxProvider } from "../providers/computer/fake/fake-sandbox.js";
import { takeoverContinuePlan } from "../runs/turn/takeover-resume.js";
import { LocalAgentHomeStore } from "../storage/home.js";
import { currentSaveLimit } from "./computer-disk.js";
import { createIdleComputerSweeper, sleepComputerIfIdle } from "./computer-idle.js";
import {
  acquireComputerExecutionLease,
  ComputerBusyError,
  ComputerRecoveryRequiredError,
  EXECUTION_LEASE_MS,
  holdComputerExecutionLeaseForTakeover,
  provisionComputer,
  recoverAbandonedBoot,
  releaseComputerExecutionLease,
  renewComputerExecutionLease,
  replaceComputer,
  waitForRunComputerLease,
} from "./computer-lifecycle.js";
import { needsOriginalDisk } from "./computer-recovery.js";
import { retireComputer } from "./computer-replacement.js";
import {
  hasComputerRepairConflict,
  performComputerUpdate,
  queueComputerUpdate,
  reconcileComputerUpdates,
} from "./computer-update.js";
import {
  checkpointAndRecordComputerWorkspace,
  checkpointAndStopComputer,
  checkpointComputerWorkspace,
  checkpointRunComputerWorkspace,
} from "./computer-workspace.js";
import { sandboxNotFoundError } from "./sandbox/sandbox-errors.js";
import { revokeScreenControl } from "./screens/computer-control.js";
import { toComputerRef } from "./screens/computer-support.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("Team Computer takeover recovery (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let identity: Awaited<ReturnType<typeof provisionMessagingIdentity>>;
  let computerId: string;
  const address = `lease-${randomUUID()}@example.test`;

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = asSystem(db.prisma);
    close = async () => {
      await prisma.messagingIdentity.deleteMany({ where: { address } });
      if (identity) {
        await prisma.organization.deleteMany({ where: { id: identity.spaceId } });
        await prisma.user.deleteMany({ where: { id: identity.userId } });
      }
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    identity = await runAsSystem("lease fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
    const bot = await prisma.bot.findUniqueOrThrow({ where: { id: identity.botId } });
    computerId = bot.computerId!;
  });

  afterAll(async () => close?.());

  async function runSaveFixture(limits?: { maxBytes: number; maxFiles: number }) {
    const root = await mkdtemp(path.join(tmpdir(), "rakazo-save-limit-"));
    const sandbox = new FakeSandboxProvider();
    const home = new LocalAgentHomeStore(root, limits);
    const deps = { prisma, sandbox, home };
    const context = {
      operationId: "save",
      traceId: "save",
      spaceId: identity.spaceId,
      userId: identity.userId,
      botId: identity.botId,
      signal: new AbortController().signal,
    };
    const key = randomUUID();
    const ref = await sandbox.provision({ botId: key, homePath: home.pathFor(key) }, context);
    const row = await prisma.computer.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        kind: ref.kind,
        scope: "team",
        scopeKey: key,
        diskUsedBytes: 100n * 1024n,
        homeKey: key,
        providerRef: ref.providerRef,
        state: "running",
      },
    });
    const save = () => checkpointRunComputerWorkspace(deps, row, ref, context);
    return { root, sandbox, home, deps, context, ref, row, save };
  }

  it.each(["export", "commit"])(
    "does not record or release a run save replaced during %s on the same disk",
    async (stage) => {
      const { root, sandbox, home, row, save } = await runSaveFixture();
      try {
        const successor = new Date(Date.now() + 6 * 60_000);
        const replaceClaim = () =>
          prisma.computer.update({ where: { id: row.id }, data: { updatedAt: successor } });
        vi.spyOn(sandbox, "exportWorkspace").mockImplementationOnce(async function* () {
          if (stage === "export") await replaceClaim();
          yield { path: "old", content: Buffer.from("old") };
        });
        const commit = vi.spyOn(home, "commit").mockImplementationOnce(async () => {
          await replaceClaim();
          return "late-revision";
        });
        const result = await save();
        expect(await prisma.computer.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
          state: "suspending",
          updatedAt: successor,
          homeRevision: row.homeRevision,
        });
        expect(result).toBeUndefined();
        expect(commit).toHaveBeenCalledTimes(stage === "export" ? 0 : 1);
      } finally {
        await prisma.computer.delete({ where: { id: row.id } });
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("retries after cleanup even when the disk is still larger than at run start", async () => {
    const { root, sandbox, context, ref, row, save } = await runSaveFixture({
      maxBytes: 128 * 1024,
      maxFiles: 10,
    });
    let used = 300;
    vi.spyOn(sandbox, "execute").mockImplementation(async function* () {
      yield { type: "stdout", data: `disk 400 ${used} ${400 - used} 75% /` };
      yield { type: "exit", code: 0 };
    });
    try {
      const write = (kib: number) =>
        sandbox.writeFile(ref, { path: "file", content: Buffer.alloc(kib * 1024) }, context);
      await write(200);
      await expect(save()).rejects.toBeInstanceOf(WorkspaceTooLargeError);
      await expect(save()).resolves.toBeUndefined();
      await write(20);
      used = 120;
      await expect(save()).resolves.toBeTruthy();
    } finally {
      await prisma.computer.delete({ where: { id: row.id } });
      await rm(root, { recursive: true, force: true });
    }
  });

  it("compares cleanup after wake with the disk usage at the refused sleep save", async () => {
    const { root, sandbox, deps, context, ref, row, save } = await runSaveFixture({
      maxBytes: 2,
      maxFiles: 10,
    });
    const lifecycle = {
      ...deps,
      jobs: { enqueue: vi.fn(), cancel: vi.fn(), cancelIn: vi.fn() } as unknown as JobPublisher,
      events: { append: vi.fn() } as unknown as ThreadEvents,
      dataDir: root,
    };
    let used = 300;
    vi.spyOn(sandbox, "execute").mockImplementation(async function* () {
      yield { type: "stdout", data: `disk 400 ${used} ${400 - used} 75% /` };
      yield { type: "exit", code: 0 };
    });
    try {
      await sandbox.writeFile(ref, { path: "file", content: Buffer.from("abc") }, context);
      await sleepComputerIfIdle(lifecycle, row.id);
      const asleep = await prisma.computer.findUniqueOrThrow({ where: { id: row.id } });
      expect(asleep.state).toBe("suspended");
      expect(currentSaveLimit(asleep)?.diskUsedBytes).toBe(300 * 1024);
      await provisionComputer(lifecycle, row.id, { ...context, botId: undefined });
      await expect(save()).resolves.toBeUndefined();
      await sandbox.writeFile(ref, { path: "file", content: Buffer.from("a") }, context);
      used = 120;
      await expect(save()).resolves.toBeTruthy();
    } finally {
      await prisma.computer.delete({ where: { id: row.id } });
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["idle", "screen"])(
    "keeps a refused save through %s cleanup when the disk disappears",
    async (cleanup) => {
      const { root, sandbox, deps, context, ref, row, save } = await runSaveFixture({
        maxBytes: 2,
        maxFiles: 10,
      });
      const lifecycle = {
        ...deps,
        jobs: { enqueue: vi.fn(), cancel: vi.fn(), cancelIn: vi.fn() } as unknown as JobPublisher,
        events: { append: vi.fn() } as unknown as ThreadEvents,
        dataDir: root,
      };
      try {
        await sandbox.writeFile(ref, { path: "file", content: Buffer.from("a") }, context);
        await expect(save()).resolves.toBeTruthy();
        await sandbox.writeFile(ref, { path: "file", content: Buffer.from("abc") }, context);
        await expect(save()).rejects.toBeInstanceOf(WorkspaceTooLargeError);
        const gone = sandboxNotFoundError("missing disk");
        if (cleanup === "idle") {
          // Older releases recorded the refusal without identifying the disk.
          await prisma.$executeRaw`
            UPDATE "computers" SET "homeSaveLimit" = "homeSaveLimit" - 'disk' WHERE id = ${row.id}
          `;
          vi.spyOn(sandbox, "exportWorkspace").mockImplementation(() => {
            throw gone;
          });
          await sleepComputerIfIdle(lifecycle, row.id);
        } else {
          Object.assign(sandbox, {
            setScreenControl: async () => {
              throw gone;
            },
          });
          const { id, homeKey, kind, providerRef } = row;
          // Replay the refusal with its write still uncommitted when screen cleanup starts.
          const refused = await prisma.computer.findUniqueOrThrow({ where: { id } });
          await prisma.computer.update({
            where: { id },
            data: { homeSaveLimit: Prisma.DbNull, updatedAt: refused.updatedAt },
          });
          let release: Promise<void> | undefined;
          try {
            await prisma.$transaction(async (tx) => {
              await tx.computer.update({
                where: { id },
                data: { homeSaveLimit: refused.homeSaveLimit!, updatedAt: refused.updatedAt },
              });
              release = revokeScreenControl(
                deps,
                { id, homeKey, kind, providerRef },
                context,
                undefined,
              );
              await vi.waitFor(async () => {
                const [blocked] = await tx.$queryRaw<[{ waiting: boolean }]>`
                  SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`;
                expect(blocked.waiting).toBe(true);
              });
            });
          } finally {
            await release;
          }
        }
        const stopped = await prisma.computer.findUniqueOrThrow({ where: { id: row.id } });
        expect(stopped.state).toBe("stopped");
        expect(stopped.providerRef).toBe(ref.providerRef);
        vi.spyOn(sandbox, "provision").mockRejectedValueOnce(gone);
        await expect(
          provisionComputer(lifecycle, row.id, { ...context, botId: undefined }),
        ).rejects.toBeInstanceOf(ComputerRecoveryRequiredError);
        if (cleanup === "idle") {
          await retireComputer(lifecycle, row.id, "recover", context);
          await provisionComputer(lifecycle, row.id, { ...context, botId: undefined });
          const next = await prisma.computer.findUniqueOrThrow({ where: { id: row.id } });
          expect(next.state).toBe("running");
          expect(needsOriginalDisk(next)).toBe(false);
        }
      } finally {
        await prisma.computer.delete({ where: { id: row.id } });
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["opened", "stopped", "restarted"] as const)(
    "keeps a refused backup when the computer is %s during the save without moving updatedAt",
    async (activity) => {
      const { root, sandbox, deps, context, ref, row, save } = await runSaveFixture({
        maxBytes: 2,
        maxFiles: 10,
      });
      try {
        await sandbox.writeFile(ref, { path: "file", content: Buffer.from("a") }, context);
        await expect(save()).resolves.toBeTruthy();
        await sandbox.writeFile(ref, { path: "file", content: Buffer.from("abc") }, context);
        let stampAfterActivity: Date | undefined;
        const exportWorkspace = sandbox.exportWorkspace.bind(sandbox);
        vi.spyOn(sandbox, "exportWorkspace").mockImplementationOnce(async function* (...args) {
          if (activity === "opened") {
            const updated = await prisma.computer.update({
              where: { id: row.id },
              data: { updatedAt: new Date(Date.now() + 2_000) },
            });
            stampAfterActivity = updated.updatedAt;
          } else if (activity === "stopped") {
            const updated = await prisma.computer.update({
              where: { id: row.id },
              data: { state: "suspended", updatedAt: new Date(Date.now() + 2_000) },
            });
            stampAfterActivity = updated.updatedAt;
          } else {
            await prisma.computer.update({ where: { id: row.id }, data: { state: "suspending" } });
            await prisma.computer.update({ where: { id: row.id }, data: { state: "stopped" } });
            await prisma.computer.update({ where: { id: row.id }, data: { state: "booting" } });
            const updated = await prisma.computer.update({
              where: { id: row.id },
              data: { state: "running", updatedAt: new Date(Date.now() + 2_000) },
            });
            stampAfterActivity = updated.updatedAt;
          }
          yield* exportWorkspace(...args);
        });

        await expect(
          checkpointAndRecordComputerWorkspace(deps, row, ref, context, { trigger: "run" }),
        ).rejects.toBeInstanceOf(WorkspaceTooLargeError);

        const after = await prisma.computer.findUniqueOrThrow({ where: { id: row.id } });
        expect(after.updatedAt.getTime()).toBe(stampAfterActivity!.getTime());
        expect(needsOriginalDisk(after)).toBe(true);
        expect(currentSaveLimit(after)?.limit).toBe("bytes");
      } finally {
        await prisma.computer.delete({ where: { id: row.id } });
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("keeps the original disk when a backup is refused after idle sleep reads the computer", async () => {
    const { root, sandbox, deps, context, ref, row, save } = await runSaveFixture({
      maxBytes: 2,
      maxFiles: 10,
    });
    const lifecycle = {
      ...deps,
      jobs: { enqueue: vi.fn(), cancel: vi.fn(), cancelIn: vi.fn() } as unknown as JobPublisher,
      events: { append: vi.fn() } as unknown as ThreadEvents,
      dataDir: root,
    };
    try {
      await sandbox.writeFile(ref, { path: "file", content: Buffer.from("a") }, context);
      await expect(save()).resolves.toBeTruthy();
      await sandbox.writeFile(ref, { path: "file", content: Buffer.from("abc") }, context);
      const gone = sandboxNotFoundError("missing disk");
      const exportWorkspace = sandbox.exportWorkspace.bind(sandbox);
      vi.spyOn(sandbox, "exportWorkspace")
        .mockImplementationOnce(() => ({
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              // A concurrent save hits the limit after idle sleep read the computer.
              await expect(
                checkpointComputerWorkspace(deps.home, sandbox, row.homeKey, ref, context, {
                  prisma,
                  computer: row,
                  trigger: "run",
                }),
              ).rejects.toBeInstanceOf(WorkspaceTooLargeError);
              throw gone;
            },
          }),
        }))
        .mockImplementation(exportWorkspace);

      await sleepComputerIfIdle(lifecycle, row.id);

      const stopped = await prisma.computer.findUniqueOrThrow({ where: { id: row.id } });
      expect(stopped.state).toBe("stopped");
      expect(stopped.providerRef).toBe(ref.providerRef);
      vi.spyOn(sandbox, "provision").mockRejectedValueOnce(gone);
      await expect(
        provisionComputer(lifecycle, row.id, { ...context, botId: undefined }),
      ).rejects.toBeInstanceOf(ComputerRecoveryRequiredError);
    } finally {
      await prisma.computer.delete({ where: { id: row.id } });
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["before_claim", "during_provision"] as const)(
    "requires recovery when a backup is refused %s while start is in flight",
    async (timing) => {
      const { root, sandbox, deps, context, ref, row, save } = await runSaveFixture({
        maxBytes: 2,
        maxFiles: 10,
      });
      const lifecycle = {
        ...deps,
        jobs: { enqueue: vi.fn(), cancel: vi.fn(), cancelIn: vi.fn() } as unknown as JobPublisher,
        events: { append: vi.fn() } as unknown as ThreadEvents,
        dataDir: root,
      };
      try {
        await sandbox.writeFile(ref, { path: "file", content: Buffer.from("a") }, context);
        await expect(save()).resolves.toBeTruthy();
        await sandbox.writeFile(ref, { path: "file", content: Buffer.from("abc") }, context);
        const exportStarted = deferred();
        const finishExport = deferred();
        const realExport = sandbox.exportWorkspace.bind(sandbox);
        let inFlightSave: Promise<unknown> | undefined;
        if (timing === "during_provision") {
          vi.spyOn(sandbox, "exportWorkspace").mockImplementationOnce(async function* (...args) {
            exportStarted.resolve();
            await finishExport.promise;
            yield* realExport(...args);
          });
          inFlightSave = checkpointComputerWorkspace(
            deps.home,
            sandbox,
            row.homeKey,
            ref,
            context,
            {
              prisma,
              computer: row,
              trigger: "run",
            },
          );
          await exportStarted.promise;
        }
        const gone = sandboxNotFoundError("missing disk");
        vi.spyOn(sandbox, "isRunning").mockImplementationOnce(async () => {
          if (timing === "before_claim") {
            await expect(
              checkpointComputerWorkspace(deps.home, sandbox, row.homeKey, ref, context, {
                prisma,
                computer: row,
                trigger: "run",
              }),
            ).rejects.toBeInstanceOf(WorkspaceTooLargeError);
          }
          return false;
        });
        const realProvision = sandbox.provision.bind(sandbox);
        vi.spyOn(sandbox, "provision").mockImplementationOnce(
          async (req: { botId: string; homePath: string; resumeOnly?: boolean }, ctx) => {
            if (timing === "before_claim") {
              expect(req.resumeOnly).toBe(true);
              throw gone;
            }
            finishExport.resolve();
            await expect(inFlightSave).rejects.toBeInstanceOf(WorkspaceTooLargeError);
            const replacement = await realProvision(
              { botId: req.botId, homePath: req.homePath },
              ctx,
            );
            return { ...replacement, fresh: true };
          },
        );

        await expect(
          provisionComputer(lifecycle, row.id, { ...context, botId: undefined }),
        ).rejects.toBeInstanceOf(ComputerRecoveryRequiredError);

        const after = await prisma.computer.findUniqueOrThrow({ where: { id: row.id } });
        expect(after.providerRef).toBe(ref.providerRef);
        expect(needsOriginalDisk(after)).toBe(true);
      } finally {
        await prisma.computer.delete({ where: { id: row.id } });
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("backs off only proven workspace refusals when staging has less room than the save limit", async () => {
    // Use a synthetic limit above local capacity without allocating any files.
    const maxBytes = 2 ** 49;
    const { root, sandbox, row, save } = await runSaveFixture({ maxBytes, maxFiles: 10 });
    const exports = vi.spyOn(sandbox, "exportWorkspace");
    try {
      for (const bytes of [maxBytes, maxBytes + 1]) {
        exports.mockImplementationOnce(() => {
          throw new WorkspaceTooLargeError("bytes", { bytes, files: 1 });
        });
        await expect(save()).rejects.toBeInstanceOf(WorkspaceTooLargeError);
      }
      await expect(save()).resolves.toBeUndefined();
      expect(exports).toHaveBeenCalledTimes(2);
    } finally {
      await prisma.computer.delete({ where: { id: row.id } });
      await rm(root, { recursive: true, force: true });
    }
  });

  it("protects the only current disk after a read failure until a complete save succeeds", async () => {
    const { root, sandbox, deps, ref, row, context, save } = await runSaveFixture();
    try {
      await sandbox.writeFile(ref, { path: "file", content: Buffer.from("first") }, context);
      await save();
      const read = () => prisma.computer.findUniqueOrThrow({ where: { id: row.id } });
      const before = await read();
      const exports = vi.spyOn(sandbox, "exportWorkspace").mockImplementationOnce(() => {
        throw new WorkspaceSaveFailedError("unreadable");
      });
      await expect(save()).rejects.toBeInstanceOf(WorkspaceSaveFailedError);
      const blocked = await read();
      expect(blocked.homeRevision).toBe(before.homeRevision);
      expect(currentSaveLimit(blocked)?.limit).toBe("unreadable");
      expect(needsOriginalDisk(blocked)).toBe(true);
      await expect(save()).resolves.toBeUndefined();
      expect(exports).toHaveBeenCalledTimes(1);
      await sandbox.writeFile(ref, { path: "file", content: Buffer.from("fixed") }, context);
      await expect(checkpointAndStopComputer(deps, blocked, ref, context)).resolves.toBe("stopped");
      expect(exports).toHaveBeenCalledTimes(2);
      expect(currentSaveLimit(await read())).toBeUndefined();
    } finally {
      await prisma.computer.delete({ where: { id: row.id } });
      await rm(root, { recursive: true, force: true });
    }
  });

  it("backs off oversized run saves across workers but still checkpoints before stop", async () => {
    const limits = { maxBytes: 2, maxFiles: 10 };
    const { root, sandbox, deps, context, ref, row, save } = await runSaveFixture(limits);
    const exports = vi.spyOn(sandbox, "exportWorkspace");
    try {
      await sandbox.writeFile(ref, { path: "file", content: Buffer.from("abc") }, context);
      await expect(save()).rejects.toBeInstanceOf(WorkspaceTooLargeError);
      await expect(save()).resolves.toBeUndefined();
      expect(exports).toHaveBeenCalledTimes(1);
      await prisma.computer.update({ where: { id: row.id }, data: { diskUsedBytes: 50n * 1024n } });
      await expect(save()).rejects.toBeInstanceOf(WorkspaceTooLargeError);
      const transition = (state: string) =>
        prisma.computer.update({ where: { id: row.id }, data: { state } });
      await transition("suspending");
      const asleep = await transition("suspended");
      expect(currentSaveLimit(asleep)?.limit).toBe("bytes");
      expect(currentSaveLimit({ ...asleep, providerRef: "replacement" })).toBeUndefined();
      const resumed = await provisionComputer(
        {
          ...deps,
          jobs: { enqueue: vi.fn(), cancel: vi.fn(), cancelIn: vi.fn() } as unknown as JobPublisher,
          events: { append: vi.fn() } as unknown as ThreadEvents,
          dataDir: root,
        },
        row.id,
        { ...context, botId: undefined },
      );
      expect(resumed.providerRef).toBe(ref.providerRef);
      const currentLimit = async () =>
        currentSaveLimit(await prisma.computer.findUniqueOrThrow({ where: { id: row.id } }));
      expect((await currentLimit())?.retryAt).toBe(currentSaveLimit(asleep)?.retryAt);
      await expect(save()).resolves.toBeUndefined();
      limits.maxBytes = 3;
      await expect(save()).resolves.toBeTruthy();
      expect(await currentLimit()).toBeUndefined();
      limits.maxBytes = 2;
      await expect(save()).rejects.toBeInstanceOf(WorkspaceTooLargeError);
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now + 31 * 60_000);
      try {
        await expect(save()).rejects.toBeInstanceOf(WorkspaceTooLargeError);
        await sandbox.writeFile(ref, { path: "file", content: Buffer.from("a") }, context);
        await expect(save()).resolves.toBeUndefined();
        // Cleanup during a run happens after its initial disk measurement.
        vi.spyOn(sandbox, "execute").mockImplementationOnce(async function* () {
          yield { type: "stdout", data: "disk 100 20 80 20% /" };
          yield { type: "exit", code: 0 };
        });
        await expect(save()).resolves.toBeTruthy();
        await sandbox.writeFile(ref, { path: "file", content: Buffer.from("abc") }, context);
        await expect(save()).rejects.toBeInstanceOf(WorkspaceTooLargeError);
        await sandbox.writeFile(ref, { path: "file", content: Buffer.from("a") }, context);
        await expect(checkpointAndStopComputer(deps, row, ref, context)).resolves.toBe("stopped");
        expect(exports).toHaveBeenCalledTimes(8);
      } finally {
        clock.mockRestore();
      }
    } finally {
      await prisma.computer.delete({ where: { id: row.id } });
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    "update",
    "start",
    "stop",
    "reconnect",
    "abandoned",
    "running",
    "vanished",
    "crashed",
    "lost",
    "unprepared",
  ] as const)(
    "does not save a half-restored replacement over the last good save (next %s)",
    async (next) => {
      const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-unrestored-"));
      const sandbox = new FakeSandboxProvider();
      const home = new LocalAgentHomeStore(dataDir);
      const deps = {
        prisma,
        sandbox,
        home,
        jobs: { enqueue: vi.fn(), cancel: vi.fn(), cancelIn: vi.fn() } as unknown as JobPublisher,
        events: { append: vi.fn() } as unknown as ThreadEvents,
        dataDir,
      };
      const context = {
        operationId: "update",
        traceId: "update",
        spaceId: identity.spaceId,
        userId: identity.userId,
        botId: identity.botId,
        signal: new AbortController().signal,
      } satisfies AdapterContext;
      const row = () => prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
      const homeFiles = async () => {
        const names: string[] = [];
        for await (const file of home.exportHome((await row()).homeKey, context))
          names.push(file.path);
        return names.sort();
      };
      // The restore stops after one file.
      const failRestore = () => {
        const importWorkspace = sandbox.importWorkspace.bind(sandbox);
        vi.spyOn(sandbox, "importWorkspace").mockImplementationOnce(async (ref, files, ctx) => {
          await importWorkspace(
            ref,
            (async function* () {
              for await (const file of files) {
                yield file;
                return;
              }
            })(),
            ctx,
          );
          throw new Error("restore interrupted");
        });
      };
      try {
        await prisma.computer.update({
          where: { id: computerId },
          data: { kind: "fake", state: "stopped", providerRef: null, restorePending: false },
        });
        const first = await provisionComputer(deps, computerId, context);
        for (const name of ["a.txt", "b.txt"]) {
          await sandbox.writeFile(
            first,
            { path: name, content: new TextEncoder().encode(name) },
            context,
          );
        }
        await replaceComputer(deps, computerId, "update", context);
        expect(await homeFiles()).toEqual(["a.txt", "b.txt"]);

        if (next === "crashed" || next === "lost") {
          // The machine disappears and is recreated under the same name, and the worker dies
          // part-way through the restore, or inside the provider call before it returns, so no
          // failure handling runs.
          sandbox.boxes.delete(first.id);
          const started = deferred();
          if (next === "lost") {
            const provision = sandbox.provision.bind(sandbox);
            vi.spyOn(sandbox, "provision").mockImplementationOnce(async (...args) => {
              await provision(...args);
              started.resolve();
              return new Promise(() => undefined);
            });
          } else {
            const importWorkspace = sandbox.importWorkspace.bind(sandbox);
            vi.spyOn(sandbox, "importWorkspace").mockImplementationOnce(async (ref, files, ctx) => {
              await importWorkspace(
                ref,
                (async function* () {
                  for await (const file of files) {
                    yield file;
                    return;
                  }
                })(),
                ctx,
              );
              started.resolve();
              await new Promise(() => undefined);
            });
          }
          void provisionComputer(deps, computerId, context);
          await started.promise;
          await prisma.computer.update({
            where: { id: computerId },
            data: { updatedAt: new Date(0) },
          });
          // Reclaiming the abandoned start retries the restore; this one is interrupted too.
          failRestore();
          await expect(provisionComputer(deps, computerId, context)).rejects.toThrow();
        } else if (next === "unprepared") {
          // The machine disappears and is recreated under the same name, setting it up fails before
          // any restore, and it cannot be deleted.
          sandbox.boxes.delete(first.id);
          vi.spyOn(sandbox, "prepare").mockRejectedValueOnce(new Error("setup failed"));
          vi.spyOn(sandbox, "destroy").mockRejectedValueOnce(new Error("provider deletion failed"));
          await expect(provisionComputer(deps, computerId, context)).rejects.toThrow();
        } else if (next === "vanished") {
          // The running machine disappears; the provider recreates it under the same name, the
          // restore fails, and the new machine cannot be deleted.
          sandbox.boxes.delete(first.id);
          failRestore();
          vi.spyOn(sandbox, "destroy").mockRejectedValueOnce(new Error("provider deletion failed"));
          await expect(provisionComputer(deps, computerId, context)).rejects.toThrow();
        } else {
          // The next update's restore fails, and the broken replacement cannot be deleted.
          failRestore();
          const destroy = sandbox.destroy.bind(sandbox);
          vi.spyOn(sandbox, "destroy")
            .mockImplementationOnce(destroy)
            .mockRejectedValueOnce(new Error("provider deletion failed"));
          await expect(replaceComputer(deps, computerId, "update", context)).rejects.toThrow();
        }
        expect(await row()).toMatchObject({
          state: "error",
          providerRef: first.providerRef,
          restorePending: true,
        });
        const { homeRevisionAt: savedAt, restoreRetryAt } = await row();
        if (next !== "unprepared" && next !== "update") {
          expect(restoreRetryAt).toBeInstanceOf(Date);
        }

        const expected = ["a.txt", "b.txt"];
        if (next === "start") {
          const started = await provisionComputer(deps, computerId, context);
          await sandbox.writeFile(
            started,
            { path: "c.txt", content: new TextEncoder().encode("c.txt") },
            context,
          );
          expected.push("c.txt");
        } else if (next === "stop") {
          const stopping = await row();
          await checkpointAndStopComputer(deps, stopping, toComputerRef(stopping), context);
          expect(await homeFiles()).toEqual(expected);
          expect(await row()).toMatchObject({ restorePending: true, homeRevisionAt: savedAt });
        } else if (next === "reconnect") {
          // A Reset that claimed it died, and the restore fails again on the reclaim.
          await prisma.computer.update({
            where: { id: computerId },
            data: { state: "suspending", updatedAt: new Date(0) },
          });
          failRestore();
          await expect(provisionComputer(deps, computerId, context)).rejects.toBeInstanceOf(
            ComputerRecoveryRequiredError,
          );
          expect(await row()).toMatchObject({ state: "quarantined", restorePending: true });
          await expect(provisionComputer(deps, computerId, context)).rejects.toBeInstanceOf(
            ComputerRecoveryRequiredError,
          );
          expect(await homeFiles()).toEqual(expected);
          await replaceComputer(deps, computerId, "recover", context);
          expect((await row()).restoreRetryAt).toBeNull();
          return;
        } else if (next === "abandoned") {
          // Idle sleep stops an abandoned claim on it without saving.
          await prisma.computer.update({
            where: { id: computerId },
            data: { state: "suspending", updatedAt: new Date(0) },
          });
          await sleepComputerIfIdle(deps, computerId);
          expect(await homeFiles()).toEqual(expected);
          expect(await row()).toMatchObject({
            state: "suspended",
            restorePending: true,
            homeRevisionAt: savedAt,
          });
        } else if (next === "crashed" || next === "lost") {
          const started = await provisionComputer(deps, computerId, context);
          expect([...sandbox.boxes.get(started.id)!.files.keys()].sort()).toEqual(expected);
          expect(await homeFiles()).toEqual(expected);
        } else if (next === "vanished") {
          const stopping = await row();
          await checkpointAndStopComputer(deps, stopping, toComputerRef(stopping), context);
          await prisma.computer.update({
            where: { id: computerId },
            data: { state: "suspending", updatedAt: new Date(0) },
          });
          await sleepComputerIfIdle(deps, computerId);
          expect(await homeFiles()).toEqual(expected);
          expect(await row()).toMatchObject({ restorePending: true, homeRevisionAt: savedAt });
          const started = await provisionComputer(deps, computerId, context);
          expect([...sandbox.boxes.get(started.id)!.files.keys()].sort()).toEqual(expected);
        } else if (next === "running") {
          // An older release running beside this one activated it without clearing the mark.
          await prisma.computer.update({ where: { id: computerId }, data: { state: "running" } });
          const started = await provisionComputer(deps, computerId, context);
          expect([...sandbox.boxes.get(started.id)!.files.keys()].sort()).toEqual(expected);
        }
        const replacement = await replaceComputer(deps, computerId, "update", context);
        expect(await homeFiles()).toEqual(expected);
        expect((await row()).restoreRetryAt).toBeNull();
        if (next === "update") expect((await row()).homeRevisionAt).toEqual(savedAt);
        expect([...sandbox.boxes.get(replacement.id)!.files.keys()].sort()).toEqual(expected);
      } finally {
        vi.restoreAllMocks();
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  );

  it.each(["before", "during"] as const)(
    "does not save a run's export when a start that replaces and restores the machine began %s it",
    async (when) => {
      const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-run-save-aba-"));
      const sandbox = new FakeSandboxProvider();
      const home = new LocalAgentHomeStore(dataDir);
      const deps = {
        prisma,
        sandbox,
        home,
        jobs: { enqueue: vi.fn(), cancel: vi.fn(), cancelIn: vi.fn() } as unknown as JobPublisher,
        events: { append: vi.fn() } as unknown as ThreadEvents,
        dataDir,
      };
      const context = {
        operationId: "run",
        traceId: "run",
        spaceId: identity.spaceId,
        userId: identity.userId,
        botId: identity.botId,
        signal: new AbortController().signal,
      } satisfies AdapterContext;
      const { scope } = await prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
      const homeFiles = async (homeKey: string) => {
        const names: string[] = [];
        for await (const file of home.exportHome(homeKey, context)) names.push(file.path);
        return names.sort();
      };
      try {
        await prisma.computer.update({
          where: { id: computerId },
          data: {
            kind: "fake",
            scope: "dedicated",
            state: "stopped",
            providerRef: null,
            restorePending: false,
          },
        });
        const first = await provisionComputer(deps, computerId, context);
        for (const name of ["a.txt", "b.txt"]) {
          await sandbox.writeFile(
            first,
            { path: name, content: new TextEncoder().encode(name) },
            context,
          );
        }
        const running = await replaceComputer(deps, computerId, "update", context);
        const saved = await prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
        expect(await homeFiles(saved.homeKey)).toEqual(["a.txt", "b.txt"]);

        // The machine is lost and a start recreates it under the same name and restores it. The
        // start has either already claimed the computer when the run's save begins, or begins
        // during the export; the save streams the old machine's first file only.
        sandbox.boxes.delete(running.id);
        const gate = deferred();
        const provision = sandbox.provision.bind(sandbox);
        const provisioning = vi
          .spyOn(sandbox, "provision")
          .mockImplementationOnce(async (...args) => {
            await gate.promise;
            return provision(...args);
          });
        let start: Promise<unknown> | undefined;
        const begin = () => {
          start = provisionComputer(deps, computerId, context);
        };
        if (when === "before") {
          begin();
          await vi.waitFor(() => expect(provisioning).toHaveBeenCalled());
        }
        vi.spyOn(sandbox, "exportWorkspace").mockImplementationOnce(async function* () {
          yield { path: "a.txt", content: new TextEncoder().encode("a.txt") };
          if (!start) begin();
          gate.resolve();
          await start;
        });
        await expect(
          checkpointRunComputerWorkspace(deps, saved, running, context),
        ).resolves.toBeUndefined();
        gate.resolve();
        await start;

        const after = await prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
        expect(after).toMatchObject({
          state: "running",
          restorePending: false,
          homeRevision: saved.homeRevision,
        });
        expect(after.screenGeneration).not.toBe(saved.screenGeneration);
        expect(await homeFiles(saved.homeKey)).toEqual(["a.txt", "b.txt"]);
        expect([...sandbox.boxes.get(running.id)!.files.keys()].sort()).toEqual(["a.txt", "b.txt"]);
      } finally {
        vi.restoreAllMocks();
        await prisma.computer.update({ where: { id: computerId }, data: { scope } });
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  );

  it("does not let a stale-start reclaim activate a machine the start marked meanwhile", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-reclaim-marked-"));
    const sandbox = new FakeSandboxProvider();
    const home = new LocalAgentHomeStore(dataDir);
    const deps = {
      prisma,
      sandbox,
      home,
      jobs: { enqueue: vi.fn(), cancel: vi.fn(), cancelIn: vi.fn() } as unknown as JobPublisher,
      events: { append: vi.fn() } as unknown as ThreadEvents,
      dataDir,
    };
    const context = {
      operationId: "reclaim",
      traceId: "reclaim",
      spaceId: identity.spaceId,
      userId: identity.userId,
      botId: identity.botId,
      signal: new AbortController().signal,
    } satisfies AdapterContext;
    try {
      await prisma.computer.update({
        where: { id: computerId },
        data: { kind: "fake", state: "stopped", providerRef: null, restorePending: false },
      });
      const first = await provisionComputer(deps, computerId, context);
      for (const name of ["a.txt", "b.txt"]) {
        await sandbox.writeFile(
          first,
          { path: name, content: new TextEncoder().encode(name) },
          context,
        );
      }
      const running = await replaceComputer(deps, computerId, "update", context);
      // An older start claimed the computer long ago, the provider recreated its machine under
      // the same name, and only part of the restore has landed yet.
      sandbox.boxes.get(running.id)!.files.delete("b.txt");
      const stale = await prisma.computer.update({
        where: { id: computerId },
        data: { state: "booting", updatedAt: new Date(0) },
      });
      // That start marks the machine just after this reclaim last read the row.
      const findRun = prisma.run.findFirst.bind(prisma.run);
      vi.spyOn(prisma.run, "findFirst")
        .mockImplementationOnce(findRun)
        .mockImplementationOnce((async (args: Parameters<typeof findRun>[0]) => {
          await prisma.computer.update({
            where: { id: computerId },
            data: { restorePending: true, updatedAt: stale.updatedAt },
          });
          return findRun(args);
        }) as never);
      await expect(provisionComputer(deps, computerId, context)).rejects.toBeInstanceOf(
        ComputerBusyError,
      );
      vi.restoreAllMocks();
      expect(await prisma.computer.findUniqueOrThrow({ where: { id: computerId } })).toMatchObject({
        state: "booting",
        restorePending: true,
      });

      // The older start fails and leaves it marked; the next start restores it.
      await prisma.computer.update({ where: { id: computerId }, data: { state: "error" } });
      const restored = await provisionComputer(deps, computerId, context);
      expect([...sandbox.boxes.get(restored.id)!.files.keys()].sort()).toEqual(["a.txt", "b.txt"]);
    } finally {
      vi.restoreAllMocks();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("updates under its maintenance while a later run waits, but not while a run holds a lease", async () => {
    const { spaceId, botId, threadId, userId } = identity;
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-maintenance-"));
    const deps = {
      prisma,
      sandbox: new FakeSandboxProvider(),
      home: new LocalAgentHomeStore(dataDir),
      jobs: { enqueue: vi.fn(), cancel: vi.fn(), cancelIn: vi.fn() } as unknown as JobPublisher,
      events: { append: vi.fn() } as unknown as ThreadEvents,
      dataDir,
    };
    const context = {
      operationId: "maintenance",
      traceId: "maintenance",
      spaceId,
      userId,
      botId,
      signal: new AbortController().signal,
    } satisfies AdapterContext;

    const run = await prisma.run.create({
      data: {
        spaceId,
        botId,
        threadId,
        userId,
        prompt: "fixture",
        status: "queued",
        trigger: "user",
      },
    });
    try {
      await prisma.computer.update({
        where: { id: computerId },
        data: { kind: "fake", state: "stopped", providerRef: null, restorePending: false },
      });
      await provisionComputer(deps, computerId, context);
      await prisma.computer.update({
        where: { id: computerId },
        data: { maintenanceId: context.operationId },
      });
      await expect(
        acquireComputerExecutionLease(prisma, { computerId, botId, runId: run.id }),
      ).rejects.toBeInstanceOf(ComputerBusyError);
      await expect(replaceComputer(deps, computerId, "update", context)).resolves.toBeTruthy();

      await prisma.computerExecutionLease.upsert({
        where: { computerId_botId: { computerId, botId } },
        create: {
          computerId,
          botId,
          runId: run.id,
          fence: 1,
          expiresAt: new Date(Date.now() + 60_000),
        },
        update: { runId: run.id, expiresAt: new Date(Date.now() + 60_000) },
      });
      await expect(replaceComputer(deps, computerId, "update", context)).rejects.toBeInstanceOf(
        ComputerBusyError,
      );
    } finally {
      await prisma.computerExecutionLease.updateMany({
        where: { computerId },
        data: { expiresAt: new Date(0) },
      });
      await prisma.run.update({ where: { id: run.id }, data: { status: "cancelled" } });
      await prisma.computer.update({ where: { id: computerId }, data: { maintenanceId: null } });
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("reports a reset conflict when a run waits for input without a lease", async () => {
    const { spaceId, botId, threadId, userId } = identity;
    const task = {
      id: crypto.randomUUID(),
      spaceId,
      botId,
      threadId,
      userId,
      prompt: "fixture",
      status: "running",
    };
    try {
      await prisma.run.create({
        data: {
          spaceId,
          botId,
          threadId,
          userId,
          taskId: task.id,
          prompt: task.prompt,
          status: "waiting_input",
          trigger: "user",
        },
      });
      await expect(hasComputerRepairConflict(prisma, computerId, botId, false)).resolves.toBe(true);
    } finally {
      await prisma.run.delete({ where: { taskId: task.id } });
    }
  });

  it("updates a computer whose run waits for an answer, but not one whose run is queued", async () => {
    const { spaceId, botId, threadId, userId } = identity;
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-waiting-update-"));
    const deps = {
      prisma,
      sandbox: new FakeSandboxProvider(),
      home: new LocalAgentHomeStore(dataDir),
      jobs: {
        enqueue: vi.fn(async () => {}),
        cancel: vi.fn(),
        cancelIn: vi.fn(),
      } as unknown as JobPublisher,
      events: { append: vi.fn() } as unknown as ThreadEvents,
      dataDir,
    };

    const run = await prisma.run.create({
      data: {
        spaceId,
        botId,
        threadId,
        userId,
        prompt: "fixture",
        status: "waiting_input",
        trigger: "user",
      },
    });
    try {
      await prisma.computer.update({
        where: { id: computerId },
        data: { kind: "fake", state: "stopped", providerRef: null, maintenanceId: null },
      });
      const update = await queueComputerUpdate(deps, computerId, botId);
      await performComputerUpdate(deps, update.id);
      await expect(
        prisma.computerUpdate.findUniqueOrThrow({ where: { id: update.id } }),
      ).resolves.toMatchObject({ status: "completed" });
      await expect(prisma.run.findUniqueOrThrow({ where: { id: run.id } })).resolves.toMatchObject({
        status: "waiting_input",
      });

      await prisma.run.update({ where: { id: run.id }, data: { status: "queued" } });
      await expect(queueComputerUpdate(deps, computerId, botId)).rejects.toBeInstanceOf(
        ComputerBusyError,
      );
    } finally {
      await prisma.run.update({ where: { id: run.id }, data: { status: "cancelled" } });
      await prisma.computer.update({
        where: { id: computerId },
        data: { state: "stopped", providerRef: null, maintenanceId: null },
      });
      await prisma.computerUpdate.deleteMany({ where: { computerId } });
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("lets a stale boot be reclaimed or reset past a background helper, but not past a turn", async () => {
    const { spaceId, botId, userId } = identity;
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-helper-lifecycle-"));
    const deps = {
      prisma,
      sandbox: new FakeSandboxProvider(),
      home: new LocalAgentHomeStore(dataDir),
      jobs: { enqueue: vi.fn(), cancel: vi.fn(), cancelIn: vi.fn() } as unknown as JobPublisher,
      events: { append: vi.fn() } as unknown as ThreadEvents,
      dataDir,
    };
    const context = {
      operationId: "helper-lifecycle",
      traceId: "helper-lifecycle",
      spaceId,
      userId,
      botId,
      signal: new AbortController().signal,
    } satisfies AdapterContext;
    const helperThread = await prisma.thread.create({
      data: { spaceId, userId, helperBotId: botId },
    });

    // A live run lease, as the executor heartbeat keeps on every running run.
    const helper = await prisma.run.create({
      data: {
        spaceId,
        botId,
        threadId: helperThread.id,
        userId,
        prompt: "fixture",
        status: "running",
        trigger: "helper",
        leaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    const abandonedBoot = () =>
      prisma.computer.update({
        where: { id: computerId },
        data: { kind: "fake", state: "booting", providerRef: null, updatedAt: new Date(0) },
      });
    // A start that is not refused waits for the abandoned boot like any start; stop it there.
    const startPastAbandonedBoot = async () => {
      const waiting = new AbortController();
      const outcome = provisionComputer(deps, computerId, {
        ...context,
        signal: waiting.signal,
      }).then(
        () => "started",
        (error: unknown) => (error instanceof ComputerBusyError ? "busy" : "waited"),
      );
      setTimeout(() => waiting.abort(), 1_000);
      return outcome;
    };
    try {
      await abandonedBoot();
      expect(await startPastAbandonedBoot()).not.toBe("busy");
      await abandonedBoot();
      await expect(replaceComputer(deps, computerId, "reset", context)).resolves.toBeTruthy();
      await expect(replaceComputer(deps, computerId, "reset", context)).resolves.toBeTruthy();

      // The same run as the bot's own turn still holds every one of them.
      await prisma.run.update({ where: { id: helper.id }, data: { trigger: "user" } });
      await abandonedBoot();
      expect(await startPastAbandonedBoot()).toBe("busy");
      await expect(replaceComputer(deps, computerId, "reset", context)).rejects.toBeInstanceOf(
        ComputerBusyError,
      );
      await prisma.computer.update({ where: { id: computerId }, data: { state: "running" } });
      await expect(replaceComputer(deps, computerId, "reset", context)).rejects.toBeInstanceOf(
        ComputerBusyError,
      );
    } finally {
      await prisma.run.update({ where: { id: helper.id }, data: { status: "cancelled" } });
      await prisma.thread.delete({ where: { id: helperThread.id } });
      await prisma.computer.update({
        where: { id: computerId },
        data: { state: "stopped", providerRef: null, maintenanceId: null },
      });
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("frees a computer a vanished update left booting, then recovers it", async () => {
    const { botId } = identity;
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-abandoned-update-"));
    const jobs = {
      enqueue: vi.fn(async () => {}),
      cancel: vi.fn(),
      cancelIn: vi.fn(),
    } as unknown as JobPublisher;
    const deps = {
      prisma,
      sandbox: new FakeSandboxProvider(),
      home: new LocalAgentHomeStore(dataDir),
      jobs,
      events: { append: vi.fn() } as unknown as ThreadEvents,
      dataDir,
    };
    const update = await prisma.computerUpdate.create({
      data: {
        computerId,
        botId,
        status: "running",
        stage: "restoring",
        updatedAt: new Date(Date.now() - 2 * 60 * 60_000),
      },
    });
    const computer = () =>
      prisma.computer.findUniqueOrThrow({
        where: { id: computerId },
        select: { state: true, maintenanceId: true },
      });
    const status = async (id: string) =>
      (await prisma.computerUpdate.findUniqueOrThrow({ where: { id } })).status;
    try {
      // Teardown cleared the old machine before the dead worker started the new one.
      await prisma.computer.update({
        where: { id: computerId },
        data: {
          kind: "fake",
          state: "booting",
          providerRef: null,
          maintenanceId: update.id,
          controlHolder: "none",
          controlLeaseId: null,
          controlLeaseExpiresAt: null,
          controlBotId: null,
        },
      });
      await reconcileComputerUpdates(deps);
      expect(await status(update.id)).toBe("interrupted");
      // Marking it interrupted restarts the clock, so the next pass keeps it reserved.
      await reconcileComputerUpdates(deps);
      expect(await status(update.id)).toBe("interrupted");
      expect(await computer()).toEqual({ state: "booting", maintenanceId: update.id });

      await prisma.computerUpdate.update({
        where: { id: update.id },
        data: { updatedAt: new Date(Date.now() - 61 * 60_000) },
      });
      await reconcileComputerUpdates(deps);
      expect(await status(update.id)).toBe("failed");
      expect(await computer()).toEqual({ state: "error", maintenanceId: null });

      const recover = await queueComputerUpdate(deps, computerId, botId, "recover");
      await performComputerUpdate(deps, recover.id);
      expect(await status(recover.id)).toBe("completed");
      expect(await computer()).toEqual({ state: "running", maintenanceId: null });
    } finally {
      await prisma.computer.update({
        where: { id: computerId },
        data: { state: "stopped", providerRef: null, maintenanceId: null },
      });
      await prisma.computerUpdate.deleteMany({ where: { computerId } });
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["suspending", "fake-old", "quarantined"],
    ["suspending", null, "error"],
    ["booting", null, "error"],
    ["running", "fake-old", "running"],
    ["stopped", null, "stopped"],
    ["quarantined", "fake-old", "quarantined"],
    ["error", "fake-old", "error"],
  ] as const)(
    "releases a %s computer with machine %s left by a vanished update as %s",
    async (left, providerRef, expected) => {
      const jobs = {
        enqueue: vi.fn(async () => {}),
        cancel: vi.fn(),
        cancelIn: vi.fn(),
      } as unknown as JobPublisher;
      const update = await prisma.computerUpdate.create({
        data: {
          computerId,
          botId: identity.botId,
          status: "interrupted",
          stage: "saving",
          updatedAt: new Date(Date.now() - 61 * 60_000),
        },
      });
      try {
        await prisma.computer.update({
          where: { id: computerId },
          data: {
            state: left,
            providerRef,
            maintenanceId: update.id,
            controlHolder: "none",
            controlLeaseId: null,
            controlLeaseExpiresAt: null,
            controlBotId: null,
          },
        });
        await reconcileComputerUpdates({ prisma, jobs });
        await expect(
          prisma.computer.findUniqueOrThrow({
            where: { id: computerId },
            select: { state: true, maintenanceId: true },
          }),
        ).resolves.toEqual({ state: expected, maintenanceId: null });
        await expect(
          queueComputerUpdate({ prisma, jobs }, computerId, identity.botId, "recover"),
        ).resolves.toMatchObject({ status: "queued" });
      } finally {
        await prisma.computer.update({
          where: { id: computerId },
          data: { state: "stopped", providerRef: null, maintenanceId: null },
        });
        await prisma.computerUpdate.deleteMany({ where: { computerId } });
      }
    },
  );

  it("leaves a computer another operation reserved alone", async () => {
    const jobs = {
      enqueue: vi.fn(async () => {}),
      cancel: vi.fn(),
      cancelIn: vi.fn(),
    } as unknown as JobPublisher;
    const update = await prisma.computerUpdate.create({
      data: {
        computerId,
        botId: identity.botId,
        status: "interrupted",
        stage: "saving",
        updatedAt: new Date(Date.now() - 61 * 60_000),
      },
    });
    try {
      await prisma.computer.update({
        where: { id: computerId },
        data: { state: "suspending", providerRef: "fake-old", maintenanceId: "later-operation" },
      });
      await reconcileComputerUpdates({ prisma, jobs });
      expect(
        (await prisma.computerUpdate.findUniqueOrThrow({ where: { id: update.id } })).status,
      ).toBe("failed");
      await expect(
        prisma.computer.findUniqueOrThrow({
          where: { id: computerId },
          select: { state: true, maintenanceId: true },
        }),
      ).resolves.toEqual({ state: "suspending", maintenanceId: "later-operation" });
    } finally {
      await prisma.computer.update({
        where: { id: computerId },
        data: { state: "stopped", providerRef: null, maintenanceId: null },
      });
      await prisma.computerUpdate.deleteMany({ where: { computerId } });
    }
  });

  it("leaves an update queued when the deletion claim lands before its replacement", async () => {
    const { spaceId, botId, userId } = identity;
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-deleting-pause-"));
    const sandbox = new FakeSandboxProvider();
    // The claim commits after the update is claimed, before the replacement claims the computer.
    let claimed = false;
    const computers = new Proxy(prisma.computer, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (key === "findUniqueOrThrow" && !claimed)
          return async (...args: unknown[]) => {
            claimed = true;
            await prisma.space.update({
              where: { id: spaceId },
              data: {
                deletingAt: new Date(),
                deletionClaimId: `organization-deletion:${spaceId}:x`,
              },
            });
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const client = Object.create(prisma, { computer: { value: computers } }) as PrismaClient;
    client.$transaction = prisma.$transaction.bind(prisma) as PrismaClient["$transaction"];
    const deps = {
      prisma: client,
      sandbox,
      home: new LocalAgentHomeStore(dataDir),
      jobs: {
        enqueue: vi.fn(async () => undefined),
        cancel: vi.fn(),
        cancelIn: vi.fn(),
      } as unknown as JobPublisher,
      events: { append: vi.fn() } as unknown as ThreadEvents,
      dataDir,
    };
    const context = {
      operationId: "deleting-pause",
      traceId: "deleting-pause",
      spaceId,
      userId,
      botId,
      signal: new AbortController().signal,
    } satisfies AdapterContext;
    try {
      await prisma.computer.update({
        where: { id: computerId },
        data: { kind: "fake", state: "stopped", providerRef: null, restorePending: false },
      });
      await provisionComputer({ ...deps, prisma }, computerId, context);
      const update = await prisma.computerUpdate.create({
        data: { computerId, botId, action: "recover" },
      });
      const destroy = vi.spyOn(sandbox, "destroy");

      await performComputerUpdate(deps, update.id);

      expect(destroy).not.toHaveBeenCalled();
      // Calling the deletion off lets reconciliation run it as if it had never started.
      await expect(
        prisma.computerUpdate.findUniqueOrThrow({ where: { id: update.id } }),
      ).resolves.toMatchObject({ status: "queued" });
    } finally {
      await prisma.space.update({
        where: { id: spaceId },
        data: { deletingAt: null, deletionClaimId: null },
      });
      await prisma.computerUpdate.deleteMany({ where: { computerId } });
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it.each(["reset", "update"] as const)(
    "does not %s a computer when the deletion claim commits while it waits for the row",
    async (operation) => {
      const { spaceId, botId, userId } = identity;
      const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-deleting-race-"));
      const sandbox = new FakeSandboxProvider();
      const deps = {
        prisma,
        sandbox,
        home: new LocalAgentHomeStore(dataDir),
        jobs: {
          enqueue: vi.fn(async () => undefined),
          cancel: vi.fn(),
          cancelIn: vi.fn(),
        } as unknown as JobPublisher,
        events: { append: vi.fn() } as unknown as ThreadEvents,
        dataDir,
      };
      const context = {
        operationId: `deleting-race-${operation}`,
        traceId: `deleting-race-${operation}`,
        spaceId,
        userId,
        botId,
        signal: new AbortController().signal,
      } satisfies AdapterContext;
      /** Opens a transaction that runs `hold`, then waits until `release` to commit. */
      const held = (hold: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
        const holding = deferred();
        const released = deferred();
        const committed = prisma.$transaction(
          async (tx) => {
            await hold(tx);
            holding.resolve();
            await released.promise;
          },
          { timeout: 30_000 },
        );
        return { holding: holding.promise, release: released.resolve, committed };
      };
      const pause = () => new Promise((done) => setTimeout(done, 300));
      try {
        await prisma.computer.update({
          where: { id: computerId },
          data: { kind: "fake", state: "stopped", providerRef: null, restorePending: false },
        });
        await provisionComputer(deps, computerId, context);
        const update = await prisma.computerUpdate.create({
          data: { computerId, botId, action: "recover" },
        });
        const destroy = vi.spyOn(sandbox, "destroy");
        const row = held((tx) =>
          operation === "reset"
            ? tx.$queryRaw`SELECT id FROM computers WHERE id = ${computerId} FOR UPDATE`
            : tx.$queryRaw`SELECT id FROM computer_updates WHERE id = ${update.id} FOR UPDATE`,
        );
        await row.holding;
        const claim = held(async (tx) => {
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${spaceId}, 0))::text AS "lock"`;
          await tx.space.update({
            where: { id: spaceId },
            data: { deletingAt: new Date(), deletionClaimId: `organization-deletion:${spaceId}:x` },
          });
        });
        await claim.holding;
        const working = (
          operation === "reset"
            ? replaceComputer(deps, computerId, "reset", context)
            : performComputerUpdate(deps, update.id)
        ).catch(() => undefined);
        await pause();
        claim.release();
        await claim.committed;
        await pause();
        row.release();
        await row.committed;
        await working;

        expect(destroy).not.toHaveBeenCalled();
        // The update is left for the deletion, not claimed and failed.
        await expect(
          prisma.computerUpdate.findUniqueOrThrow({ where: { id: update.id } }),
        ).resolves.toMatchObject({ status: "queued" });
      } finally {
        await prisma.space.update({
          where: { id: spaceId },
          data: { deletingAt: null, deletionClaimId: null },
        });
        await prisma.computerUpdate.deleteMany({ where: { computerId } });
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  );

  it("neither updates nor replaces a computer in a Space that is being deleted", async () => {
    const { spaceId, botId, userId } = identity;
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-deleting-"));
    const sandbox = new FakeSandboxProvider();
    const deps = {
      prisma,
      sandbox,
      home: new LocalAgentHomeStore(dataDir),
      jobs: {
        enqueue: vi.fn(async () => undefined),
        cancel: vi.fn(),
        cancelIn: vi.fn(),
      } as unknown as JobPublisher,
      events: { append: vi.fn() } as unknown as ThreadEvents,
      dataDir,
    };
    const context = {
      operationId: "deleting-update",
      traceId: "deleting-update",
      spaceId,
      userId,
      botId,
      signal: new AbortController().signal,
    } satisfies AdapterContext;
    try {
      await prisma.computer.update({
        where: { id: computerId },
        data: { kind: "fake", state: "stopped", providerRef: null, restorePending: false },
      });
      const ref = await provisionComputer(deps, computerId, context);
      const update = await prisma.computerUpdate.create({
        data: { computerId, botId, action: "recover" },
      });
      await prisma.space.update({
        where: { id: spaceId },
        data: { deletingAt: new Date(), deletionClaimId: `organization-deletion:${spaceId}:x` },
      });
      const destroy = vi.spyOn(sandbox, "destroy");

      await performComputerUpdate(deps, update.id);
      await expect(replaceComputer(deps, computerId, "reset", context)).rejects.toBeInstanceOf(
        ComputerBusyError,
      );

      await expect(
        prisma.computerUpdate.findUniqueOrThrow({ where: { id: update.id } }),
      ).resolves.toMatchObject({ status: "queued" });
      expect(destroy).not.toHaveBeenCalled();
      await expect(
        prisma.computer.findUniqueOrThrow({ where: { id: computerId } }),
      ).resolves.toMatchObject({ providerRef: ref.providerRef });
    } finally {
      await prisma.space.update({
        where: { id: spaceId },
        data: { deletingAt: null, deletionClaimId: null },
      });
      await prisma.computerUpdate.deleteMany({ where: { computerId } });
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("lets API operations acquire new or expired leases without a worker claim", async () => {
    const input = { computerId, botId: identity.botId, runId: "boot:fixture" };
    const first = await acquireComputerExecutionLease(prisma, input);
    expect(first).not.toBeNull();
    await expect(holdComputerExecutionLeaseForTakeover(prisma, first)).resolves.toBe(true);

    // Neither the same operation nor a different API operation may steal a live lease.
    for (const runId of [input.runId, "teach:fixture", "reset:fixture"]) {
      await expect(
        acquireComputerExecutionLease(prisma, { ...input, runId }),
      ).rejects.toBeInstanceOf(ComputerBusyError);
    }
    const held = await prisma.computerExecutionLease.findUniqueOrThrow({
      where: { computerId_botId: { computerId, botId: identity.botId } },
    });
    expect(held.fence).toBe(first!.fence);
    expect(held.expiresAt.getTime()).toBeGreaterThan(Date.now() + 23 * 60 * 60_000);

    await releaseComputerExecutionLease(prisma, first);
    const next = await acquireComputerExecutionLease(prisma, { ...input, runId: "teach:fixture" });
    expect(next).toMatchObject({ runId: "teach:fixture", fence: first!.fence + 1 });
    await expect(renewComputerExecutionLease(prisma, first)).resolves.toBe(false);
    await releaseComputerExecutionLease(prisma, next);
  });

  it("recovers a hold written before waiting_takeover without letting another run steal it", async () => {
    const { spaceId, botId, threadId, userId } = identity;

    const run = await prisma.run.create({
      data: {
        spaceId,
        botId,
        threadId,
        userId,
        prompt: "fixture",
        status: "running",
        trigger: "user",
        leaseOwner: "worker-1",
        leaseFence: 1,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    const input = { computerId, botId, runId: run.id, workerId: "worker-1", runFence: 1 };
    const first = await acquireComputerExecutionLease(prisma, input);
    expect(first).not.toBeNull();
    await expect(holdComputerExecutionLeaseForTakeover(prisma, first)).resolves.toBe(true);
    const held = await prisma.computerExecutionLease.findUniqueOrThrow({
      where: { computerId_botId: { computerId, botId } },
    });
    expect(held.expiresAt.getTime()).toBeGreaterThan(Date.now() + 23 * 60 * 60_000);

    const other = await prisma.run.create({
      data: {
        spaceId,
        botId,
        threadId,
        userId,
        prompt: "fixture",
        status: "running",
        trigger: "user",
        leaseOwner: "worker-3",
        leaseFence: 1,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    const otherInput = { ...input, runId: other.id, workerId: "worker-3" };
    await expect(acquireComputerExecutionLease(prisma, otherInput)).rejects.toBeInstanceOf(
      ComputerBusyError,
    );

    // API operations also cannot steal a live worker lease, even with its run id.
    for (const runId of [run.id, "boot:fixture"]) {
      await expect(
        acquireComputerExecutionLease(prisma, { computerId, botId, runId }),
      ).rejects.toBeInstanceOf(ComputerBusyError);
    }

    // Simulate recovery claiming the expired run after a hard kill, before the pause committed.
    await prisma.run.update({
      where: { id: run.id },
      data: { leaseExpiresAt: new Date(0) },
    });
    const observed = await prisma.run.findUniqueOrThrow({ where: { id: run.id } });
    expect(takeoverContinuePlan(observed).heldForTakeover).toBe(false);
    const claimed = await prisma.run.updateMany({
      where: { id: run.id, status: "running", leaseExpiresAt: { lte: new Date() } },
      data: {
        leaseOwner: "worker-2",
        leaseFence: 2,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    expect(claimed.count).toBe(1);
    const recoveryInput = { ...input, workerId: "worker-2", runFence: 2 };
    const recovered = await acquireComputerExecutionLease(prisma, recoveryInput);
    expect(recovered).toMatchObject({ runId: run.id, fence: first!.fence + 1 });
    await expect(renewComputerExecutionLease(prisma, first)).resolves.toBe(false);
    await expect(holdComputerExecutionLeaseForTakeover(prisma, first)).resolves.toBe(false);
    await releaseComputerExecutionLease(prisma, first);

    for (const stale of [
      input,
      { ...recoveryInput, workerId: "worker-1" },
      { ...recoveryInput, runFence: 1 },
    ]) {
      await expect(acquireComputerExecutionLease(prisma, stale)).rejects.toBeInstanceOf(
        ComputerBusyError,
      );
    }
    // A concurrent claim keeps ownership locked until acquisition commits.
    await prisma.$transaction(async (tx) => {
      await tx.run.update({ where: { id: run.id }, data: { leaseFence: 2 } });
      await expect(acquireComputerExecutionLease(prisma, recoveryInput)).rejects.toBeInstanceOf(
        ComputerBusyError,
      );
    });
    const active = await prisma.computerExecutionLease.findUniqueOrThrow({
      where: { computerId_botId: { computerId, botId } },
    });
    expect(active.fence).toBe(recovered!.fence);
    expect(active.expiresAt.getTime()).toBeLessThan(Date.now() + 6 * 60_000);
    await expect(acquireComputerExecutionLease(prisma, otherInput)).rejects.toBeInstanceOf(
      ComputerBusyError,
    );
    await expect(renewComputerExecutionLease(prisma, recovered)).resolves.toBe(true);
    await releaseComputerExecutionLease(prisma, recovered);
    await expect(acquireComputerExecutionLease(prisma, otherInput)).resolves.toMatchObject({
      runId: other.id,
      fence: recovered!.fence + 1,
    });
  });

  it("leaves a free computer to a person's waiting run before background work", async () => {
    const { spaceId, botId, threadId, userId } = identity;
    await prisma.run.updateMany({
      where: { botId, status: "running" },
      data: { status: "completed" },
    });
    await prisma.computerExecutionLease.updateMany({
      where: { computerId, botId },
      data: { expiresAt: new Date(0) },
    });

    const working = (trigger: string, workerId: string) =>
      prisma.run.create({
        data: {
          spaceId,
          botId,
          threadId,
          userId,
          prompt: "fixture",
          status: "running",
          trigger,
          leaseOwner: workerId,
          leaseFence: 1,
          leaseExpiresAt: new Date(Date.now() + 60_000),
        },
      });
    const person = await working("user", "worker-person");
    const routine = await working("routine", "worker-routine");
    const personInput = {
      computerId,
      botId,
      runId: person.id,
      workerId: "worker-person",
      runFence: 1,
    };
    const routineInput = { ...personInput, runId: routine.id, workerId: "worker-routine" };

    const boot = await acquireComputerExecutionLease(prisma, {
      computerId,
      botId,
      runId: "boot:x",
    });
    const stopWaiting = new AbortController();
    const personWait = waitForRunComputerLease(prisma, personInput, stopWaiting.signal);
    await vi.waitFor(async () => {
      const row = await prisma.run.findUniqueOrThrow({ where: { id: person.id } });
      expect(row.computerUseStartedAt).not.toBeNull();
    });
    stopWaiting.abort();
    await expect(personWait).rejects.toThrow();
    await releaseComputerExecutionLease(prisma, boot);

    await expect(acquireComputerExecutionLease(prisma, routineInput)).rejects.toBeInstanceOf(
      ComputerBusyError,
    );
    const personLease = await acquireComputerExecutionLease(prisma, personInput);
    expect(personLease).toMatchObject({ runId: person.id });
    await releaseComputerExecutionLease(prisma, personLease);
    await prisma.run.update({ where: { id: person.id }, data: { status: "completed" } });
    await expect(acquireComputerExecutionLease(prisma, routineInput)).resolves.toMatchObject({
      runId: routine.id,
    });
  });

  it.each(["saving", "stopping"] as const)(
    "never leaves a computer suspending when another write lands while idle sleep is %s it",
    async (phase) => {
      await prisma.run.updateMany({
        where: { botId: identity.botId, status: "running" },
        data: { status: "completed" },
      });
      await prisma.computerExecutionLease.updateMany({
        where: { computerId },
        data: { expiresAt: new Date(0) },
      });
      const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-sleep-write-"));
      const sandbox = new FakeSandboxProvider();
      const deps = {
        prisma,
        sandbox,
        home: new LocalAgentHomeStore(dataDir),
        jobs: {
          enqueue: vi.fn().mockResolvedValue(undefined),
          cancel: vi.fn(),
          cancelIn: vi.fn(),
        } as unknown as JobPublisher,
        events: { append: vi.fn() } as unknown as ThreadEvents,
        dataDir,
      };
      const context = {
        operationId: "run",
        traceId: "run",
        spaceId: identity.spaceId,
        userId: identity.userId,
        botId: identity.botId,
        signal: new AbortController().signal,
      } satisfies AdapterContext;
      // A write that does not take the computer, as a person's control renewal does.
      const unrelatedWrite = () =>
        prisma.computer.updateMany({
          where: { id: computerId },
          data: { diskDismissedPercent: 90 },
        });
      try {
        await prisma.computer.update({
          where: { id: computerId },
          data: { kind: "fake", state: "stopped", providerRef: null, restorePending: false },
        });
        await provisionComputer(deps, computerId, context);
        if (phase === "saving") {
          const exportWorkspace = sandbox.exportWorkspace.bind(sandbox);
          vi.spyOn(sandbox, "exportWorkspace").mockImplementationOnce(async function* (ref, ctx) {
            await unrelatedWrite();
            yield* exportWorkspace(ref, ctx);
          });
        } else {
          const stop = sandbox.stop.bind(sandbox);
          vi.spyOn(sandbox, "stop").mockImplementationOnce(async (ref, ctx) => {
            await unrelatedWrite();
            await stop(ref, ctx);
          });
        }

        await sleepComputerIfIdle(deps, computerId);

        const { state } = await prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
        expect(state).toBe(phase === "saving" ? "running" : "suspended");
      } finally {
        vi.restoreAllMocks();
        await rm(dataDir, { recursive: true, force: true });
      }
    },
  );

  it("recovers abandoned booting computers for Team and dedicated scopes without touching live starts", async () => {
    const staleAt = new Date(Date.now() - EXECUTION_LEASE_MS - 1_000);
    const futureLease = new Date(Date.now() + 60_000);
    const jobs = { enqueue: vi.fn().mockResolvedValue(undefined) } as unknown as JobPublisher;
    const events = { append: vi.fn().mockResolvedValue(undefined) } as unknown as ThreadEvents;
    const dedicatedBot = await prisma.bot.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        name: "Dedicated Bot",
        color: "#3b82f6",
      },
    });
    const dedicatedComputer = await prisma.computer.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        scope: "dedicated",
        scopeKey: `dedicated:${dedicatedBot.id}`,
        homeKey: `dedicated-${dedicatedBot.id}`,
        kind: "e2b",
        state: "booting",
        providerRef: null,
        updatedAt: staleAt,
      },
    });
    await prisma.bot.update({
      where: { id: dedicatedBot.id },
      data: { computerId: dedicatedComputer.id },
    });
    const dedicatedThread = await prisma.thread.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        botId: dedicatedBot.id,
      },
    });
    const dedicatedTask = {
      id: crypto.randomUUID(),
      spaceId: identity.spaceId,
      userId: identity.userId,
      botId: dedicatedBot.id,
      threadId: dedicatedThread.id,
      prompt: "test",
      status: "running",
    };
    const liveRun = await prisma.run.create({
      data: {
        spaceId: identity.spaceId,
        botId: dedicatedBot.id,
        threadId: dedicatedThread.id,
        taskId: dedicatedTask.id,
        prompt: dedicatedTask.prompt,
        userId: identity.userId,
        status: "running",
        trigger: "chat",
        leaseOwner: "worker-1",
        leaseExpiresAt: futureLease,
        computerUseStartedAt: new Date(),
      },
    });
    try {
      // 1. Team computer with a live execution lease stays booting even when updatedAt is stale.
      await prisma.computer.update({
        where: { id: computerId },
        data: { state: "booting", providerRef: null, maintenanceId: null, updatedAt: staleAt },
      });
      await prisma.computerExecutionLease.upsert({
        where: { computerId_botId: { computerId, botId: identity.botId } },
        update: { runId: "boot:live", fence: 99, expiresAt: futureLease },
        create: {
          computerId,
          botId: identity.botId,
          runId: "boot:live",
          fence: 99,
          expiresAt: futureLease,
        },
      });
      await createIdleComputerSweeper({ prisma, jobs, events })();
      expect(await prisma.computer.findUniqueOrThrow({ where: { id: computerId } })).toMatchObject({
        state: "booting",
      });
      // 2. Dedicated computer with a live run lease stays booting even when updatedAt is stale.
      expect(
        await prisma.computer.findUniqueOrThrow({ where: { id: dedicatedComputer.id } }),
      ).toMatchObject({ state: "booting" });

      // 3. Once leases expire, both Team and dedicated abandoned boots transition to error.
      await prisma.computerExecutionLease.updateMany({
        where: { computerId },
        data: { expiresAt: new Date(0) },
      });
      await prisma.run.update({
        where: { id: liveRun.id },
        data: { leaseExpiresAt: new Date(0) },
      });
      await createIdleComputerSweeper({ prisma, jobs, events })();
      expect(await prisma.computer.findUniqueOrThrow({ where: { id: computerId } })).toMatchObject({
        state: "error",
      });
      expect(
        await prisma.computer.findUniqueOrThrow({ where: { id: dedicatedComputer.id } }),
      ).toMatchObject({ state: "error" });

      // 4. Fresh booting claim is never touched.
      await prisma.computer.update({
        where: { id: computerId },
        data: { state: "booting", updatedAt: new Date() },
      });
      const fresh = await prisma.computer.findUniqueOrThrow({ where: { id: computerId } });
      await expect(recoverAbandonedBoot({ prisma }, fresh)).resolves.toBe(false);
      expect(await prisma.computer.findUniqueOrThrow({ where: { id: computerId } })).toMatchObject({
        state: "booting",
      });
    } finally {
      await prisma.run.deleteMany({ where: { id: liveRun.id } });
      await prisma.run.deleteMany({ where: { taskId: dedicatedTask.id } });
      await prisma.thread.deleteMany({ where: { id: dedicatedThread.id } });
      await prisma.bot.deleteMany({ where: { id: dedicatedBot.id } });
      await prisma.computer.deleteMany({ where: { id: dedicatedComputer.id } });
      await prisma.computerExecutionLease.updateMany({
        where: { computerId },
        data: { expiresAt: new Date(0) },
      });
      await prisma.computer.update({
        where: { id: computerId },
        data: { state: "stopped", providerRef: null, maintenanceId: null },
      });
    }
  });
});
