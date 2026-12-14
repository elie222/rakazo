import { randomUUID } from "node:crypto";
import {
  bootstrapUserSpace,
  createDb,
  runAsSystem,
  runAsTenant,
  saveComputerHostChoice,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunContext } from "../../runs/assembly/run-context.js";
import { userComputerGate } from "../../runs/tools/run-tools-user-computer.js";
import { withHostComputerScreen } from "./host-computer-device.js";
import type { UserDeviceGateway } from "./user-device-protocol.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const token = "ab".repeat(32);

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
        if (snapshot) {
          await prisma.deploymentSettings.update({
            where: { id: "default" },
            data: {
              computerHost: snapshot.computerHost,
              defaultModelId: snapshot.defaultModelId,
              modelCreditsEnabled: snapshot.modelCreditsEnabled,
            },
          });
        } else {
          await prisma.deploymentSettings.updateMany({
            where: { id: "default" },
            data: { computerHost: null },
          });
        }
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

  // The desktop route's write. A plain save and a fresh grant share this function.
  async function saveHost(selected: "docker" | "this-mac") {
    await runAsSystem("locally authorized computer host choice", () =>
      saveComputerHostChoice(prisma, { computerHost: selected }),
    );
  }

  function pairedComputer(since: Date): UserDeviceGateway {
    return {
      connected: async () => null,
      list: async () => [],
      pairedSince: async () => since,
      request: () => (async function* () {})(),
    };
  }

  function gate(paired?: UserDeviceGateway) {
    const devices = withHostComputerScreen(paired, {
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
    // The provider clear: apps/api/src/computers/local-settings.ts:50-53.
    await runAsSystem("clear an unavailable computer host choice", () =>
      prisma.deploymentSettings.updateMany({
        where: { computerHost: "this-mac" },
        data: { computerHost: null },
      }),
    );
    const cleared = await readHost();
    expect(cleared.computerHost).toBeNull();
    expect(cleared.computerHostEnabledAt).toBeNull();
    expect(await gate()).toBe("ask");
    await pause();
    await saveHost("this-mac");
    expect(await gate()).toBe("ask");
  });

  it("host-regrant-after-failed-revoke-asks-again", async () => {
    await allowNotepad();
    // Revoke ended native access, but saving docker failed, so the row is still this computer.
    await pause();
    await runAsSystem("locally authorized computer host choice", () =>
      saveComputerHostChoice(prisma, { computerHost: "this-mac", newGrant: true }),
    );
    expect((await readHost()).computerHost).toBe("this-mac");
    expect(await gate()).toBe("ask");
    const turnedOn = await readHost();
    if (!turnedOn.computerHostEnabledAt) {
      throw new Error("fresh grant did not record when it turned on");
    }
    const approvedAt = new Date(
      Math.max(turnedOn.computerHostEnabledAt.getTime(), turnedOn.updatedAt.getTime()),
    );
    await runAsSystem("record an allow after the fresh grant", () =>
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
  });

  it("host-regrant-asks-again-with-older-paired-computer", async () => {
    const { approvedAt } = await allowNotepad();
    await pause();
    await runAsSystem("locally authorized computer host choice", () =>
      saveComputerHostChoice(prisma, { computerHost: "this-mac", newGrant: true }),
    );
    const turnedOn = await readHost();
    if (!turnedOn.computerHostEnabledAt) {
      throw new Error("fresh grant did not record when it turned on");
    }
    expect(turnedOn.computerHostEnabledAt.getTime()).toBeGreaterThan(approvedAt.getTime());
    const olderThanGrant = new Date(approvedAt.getTime() - 60_000);
    const paired = pairedComputer(olderThanGrant);
    expect(await gate(paired)).toBe("ask");
    const approvedAfter = new Date(
      Math.max(turnedOn.computerHostEnabledAt.getTime(), turnedOn.updatedAt.getTime()),
    );
    await runAsSystem("record an allow after the fresh grant", () =>
      prisma.externalEffect.create({
        data: {
          spaceId: run.spaceId,
          runId: run.id,
          kind: "user_computer_observe",
          idempotencyKey: randomUUID(),
          status: "completed",
          request: { app: "Notepad" },
          createdAt: approvedAfter,
        },
      }),
    );
    expect(await gate(paired)).toBe("allow");
  });
});
