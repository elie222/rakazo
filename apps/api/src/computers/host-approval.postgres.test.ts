import { randomUUID } from "node:crypto";
import { withHostComputerScreen } from "@rakazo/adapters";
import { LOCAL_COMPUTER_HOST_PATH, LOCAL_SETTINGS_TOKEN_HEADER } from "@rakazo/contracts";
import { bootstrapUserSpace, createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RunContext } from "../../../../packages/adapters/src/runs/assembly/run-context.js";
import { userComputerGate } from "../../../../packages/adapters/src/runs/tools/run-tools-user-computer.js";
import { mountLocalComputerHost } from "./local-settings.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const token = "ab".repeat(32);
const TRIGGER = "deployment_settings_host_enabled_at";

type HostRow = {
  computerHost: string | null;
  computerHostEnabledAt: Date | null;
  updatedAt: Date;
  modelCreditsEnabled: boolean;
  defaultModelId: string | null;
};

describe.skipIf(!databaseUrl)("host computer allow in this space", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: ReturnType<typeof createDb>["prisma"];
  let userId = "";
  let organizationId = "";
  let run: { id: string; spaceId: string; userId: string };
  let snapshot: HostRow | null = null;

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    prisma = db.prisma;
    snapshot = await runAsSystem("read host consent before the fixture", () =>
      prisma.deploymentSettings.findUnique({
        where: { id: "default" },
        select: {
          computerHost: true,
          computerHostEnabledAt: true,
          updatedAt: true,
          modelCreditsEnabled: true,
          defaultModelId: true,
        },
      }),
    );
    userId = randomUUID();
    await runAsSystem("host approval fixture user", () =>
      prisma.user.create({
        data: { id: userId, name: "Host owner", email: `${userId}@example.test` },
      }),
    );
    const { spaceId } = await runAsSystem("host approval fixture space", () =>
      bootstrapUserSpace(prisma, { id: userId }),
    );
    organizationId = (
      await runAsSystem("host approval fixture organization", () =>
        prisma.space.findUniqueOrThrow({
          where: { id: spaceId },
          select: { organizationId: true },
        }),
      )
    ).organizationId;
    run = await runAsSystem("host approval fixture run", async () => {
      const bot = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "Host",
          color: "ink",
          thread: { create: { spaceId, userId } },
        },
        include: { thread: true },
      });
      const threadId = bot.thread!.id;
      const task = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: bot.id,
          threadId,
          prompt: "Look at Notepad",
          status: "running",
        },
      });
      return prisma.run.create({
        data: {
          spaceId,
          userId,
          botId: bot.id,
          threadId,
          taskId: task.id,
          status: "running",
          trigger: "user",
        },
        select: { id: true, spaceId: true, userId: true },
      });
    });
  });

  afterAll(async () => {
    if (!db) return;
    try {
      await runAsSystem("restore deployment settings", async () => {
        await prisma.$executeRawUnsafe(
          `ALTER TABLE "deployment_settings" DISABLE TRIGGER ${TRIGGER}`,
        );
        if (snapshot) {
          await prisma.deploymentSettings.update({
            where: { id: "default" },
            data: {
              computerHost: snapshot.computerHost,
              computerHostEnabledAt: snapshot.computerHostEnabledAt,
              defaultModelId: snapshot.defaultModelId,
              modelCreditsEnabled: snapshot.modelCreditsEnabled,
            },
          });
        } else {
          await prisma.deploymentSettings.updateMany({
            where: { id: "default" },
            data: { computerHost: null, computerHostEnabledAt: null },
          });
        }
        await prisma.$executeRawUnsafe(
          `ALTER TABLE "deployment_settings" ENABLE TRIGGER ${TRIGGER}`,
        );
        if (organizationId) await prisma.organization.delete({ where: { id: organizationId } });
        if (userId) await prisma.user.delete({ where: { id: userId } });
      });
    } finally {
      await prisma.$disconnect();
      await db.pool.end();
    }
  });

  function readHost() {
    return runAsSystem("read host consent", () =>
      prisma.deploymentSettings.findUniqueOrThrow({
        where: { id: "default" },
        select: {
          computerHost: true,
          computerHostEnabledAt: true,
          updatedAt: true,
          modelCreditsEnabled: true,
          defaultModelId: true,
        },
      }),
    );
  }

  async function saveHost(computerHost: "docker" | "this-mac") {
    const app = new Hono();
    mountLocalComputerHost(app, { token, sandboxProvider: "docker", prisma });
    const saved = await app.request(LOCAL_COMPUTER_HOST_PATH, {
      method: "POST",
      headers: { [LOCAL_SETTINGS_TOKEN_HEADER]: token },
      body: JSON.stringify({ computerHost }),
    });
    expect(saved.status).toBe(200);
  }

  function gate() {
    const devices = withHostComputerScreen(undefined, {
      prisma,
      sandboxKind: "docker",
      url: "http://127.0.0.1:9",
      token,
    });
    const ctx = {
      deps: { prisma, userDevices: devices },
      run: { spaceId: run.spaceId, userId: run.userId, trigger: "user" },
    } as unknown as RunContext;
    return runAsTenant({ spaceId: run.spaceId, userId: run.userId }, () =>
      userComputerGate(ctx, false, "user_computer_observe", { app: "Notepad" }, "ask"),
    );
  }

  async function allowNotepad() {
    await saveHost("docker");
    await saveHost("this-mac");
    const turnedOn = await readHost();
    if (turnedOn.computerHost !== "this-mac" || !turnedOn.computerHostEnabledAt) {
      throw new Error("host access did not record when it turned on");
    }
    const approvedAt = new Date(
      Math.max(turnedOn.computerHostEnabledAt.getTime(), turnedOn.updatedAt.getTime()),
    );
    await runAsSystem("record an allow in this space", () =>
      prisma.externalEffect.create({
        data: {
          spaceId: run.spaceId,
          runId: run.id,
          kind: "user_computer_observe",
          idempotencyKey: randomUUID(),
          status: "completed",
          request: { app: "Notepad" },
          createdAt: approvedAt,
        },
      }),
    );
    expect(await gate()).toBe("allow");
    return { approvedAt, epoch: turnedOn.computerHostEnabledAt };
  }

  // The startup upsert in apps/api/src/app.ts writes the same flag back on every boot.
  async function restartApi() {
    const modelCreditsEnabled = (await readHost()).modelCreditsEnabled;
    await runAsSystem("api startup", () =>
      prisma.deploymentSettings.upsert({
        where: { id: "default" },
        create: { id: "default", modelCreditsEnabled },
        update: { modelCreditsEnabled },
      }),
    );
  }

  const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

  async function setTrigger(state: "DISABLE" | "ENABLE") {
    await runAsSystem("test fixture", () =>
      prisma.$executeRawUnsafe(`ALTER TABLE "deployment_settings" ${state} TRIGGER ${TRIGGER}`),
    );
  }

  it("host-approval-survives-api-restart", async () => {
    const { approvedAt, epoch } = await allowNotepad();
    await pause();
    await restartApi();
    const after = await readHost();
    expect(after.updatedAt.getTime()).toBeGreaterThan(approvedAt.getTime());
    expect(after.computerHostEnabledAt).toEqual(epoch);
    expect(await gate()).toBe("allow");
  });

  it("host-approval-survives-unrelated-setting", async () => {
    const { approvedAt, epoch } = await allowNotepad();
    await pause();
    await runAsSystem("unrelated setting", () =>
      prisma.deploymentSettings.update({
        where: { id: "default" },
        data: { defaultModelId: `model-${randomUUID()}` },
      }),
    );
    const after = await readHost();
    expect(after.updatedAt.getTime()).toBeGreaterThan(approvedAt.getTime());
    expect(after.computerHostEnabledAt).toEqual(epoch);
    expect(await gate()).toBe("allow");
  });

  it("host-approval-reasks-after-off-on", async () => {
    await allowNotepad();
    await saveHost("docker");
    const off = await readHost();
    expect(off.computerHost).toBe("docker");
    expect(off.computerHostEnabledAt).toBeNull();
    expect(await gate()).toBe("ask");
    await pause();
    await saveHost("this-mac");
    expect((await readHost()).computerHostEnabledAt).not.toBeNull();
    expect(await gate()).toBe("ask");
  });

  it("host-approval-survives-resave-this-mac", async () => {
    const { approvedAt, epoch } = await allowNotepad();
    await pause();
    await saveHost("this-mac");
    const after = await readHost();
    expect(after.updatedAt.getTime()).toBeGreaterThan(approvedAt.getTime());
    expect(after.computerHostEnabledAt).toEqual(epoch);
    expect(await gate()).toBe("allow");
  });

  it("host-epoch-cleared-by-provider", async () => {
    await allowNotepad();
    mountLocalComputerHost(new Hono(), { token, sandboxProvider: "e2b", prisma });
    await vi.waitFor(
      async () => {
        const row = await readHost();
        expect(row.computerHost).toBeNull();
        expect(row.computerHostEnabledAt).toBeNull();
      },
      { timeout: 5_000 },
    );
    expect(await gate()).toBe("ask");
    await pause();
    await saveHost("this-mac");
    expect(await gate()).toBe("ask");
  });

  it("host-approval-uses-updated-at-when-the-epoch-was-never-stamped", async () => {
    const { approvedAt } = await allowNotepad();
    await setTrigger("DISABLE");
    await runAsSystem(
      "clear a missing epoch",
      () =>
        prisma.$executeRaw`
        UPDATE "deployment_settings"
        SET "computerHostEnabledAt" = NULL
        WHERE id = 'default'
      `,
    );
    await setTrigger("ENABLE");
    const cleared = await readHost();
    expect(cleared.computerHost).toBe("this-mac");
    expect(cleared.computerHostEnabledAt).toBeNull();
    expect(await gate()).toBe("allow");
    await pause();
    await runAsSystem("unrelated setting moves the fallback", () =>
      prisma.deploymentSettings.update({
        where: { id: "default" },
        data: { defaultModelId: `fallback-${randomUUID()}` },
      }),
    );
    const bumped = await readHost();
    expect(bumped.computerHostEnabledAt).toBeNull();
    expect(bumped.updatedAt.getTime()).toBeGreaterThan(approvedAt.getTime());
    expect(await gate()).toBe("ask");
  });
});
