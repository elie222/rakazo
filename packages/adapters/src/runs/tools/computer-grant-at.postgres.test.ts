import { randomUUID } from "node:crypto";
import type { Prisma } from "@rakazo/db";
import { bootstrapUserSpace, createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { UserDeviceGateway } from "../../computers/host/user-device-protocol.js";
import type { RunContext } from "../assembly/run-context.js";
import {
  reopenComputerApprovalBeforeGrant,
  screenApprovalId,
  USER_COMPUTER_OBSERVE_TOOL,
  USER_COMPUTER_SHELL_TOOL,
  userComputerGate,
} from "./run-tools-user-computer.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const recordedAt = new Date("2026-01-01T00:00:00.000Z");
const cutoff = new Date("2026-06-01T00:00:00.000Z");
const currentAt = new Date("2026-06-02T00:00:00.000Z");
const staleGrantAt = new Date("2026-05-01T00:00:00.000Z");

describe.skipIf(!databaseUrl)("computer approval grant instant", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: ReturnType<typeof createDb>["prisma"];
  let userId = "";
  let organizationId = "";
  let run: { id: string; spaceId: string; userId: string };
  let untouchedId = "";

  beforeAll(async () => {
    db = createDb(databaseUrl!);
    prisma = db.prisma;
    userId = randomUUID();
    await runAsSystem("computer grant fixture user", () =>
      prisma.user.create({
        data: { id: userId, name: "Grant owner", email: `${userId}@example.test` },
      }),
    );
    const { spaceId } = await runAsSystem("computer grant fixture space", () =>
      bootstrapUserSpace(prisma, { id: userId }),
    );
    organizationId = (
      await runAsSystem("computer grant fixture organization", () =>
        prisma.space.findUniqueOrThrow({
          where: { id: spaceId },
          select: { organizationId: true },
        }),
      )
    ).organizationId;
    run = await runAsSystem("computer grant fixture run", async () => {
      const bot = await prisma.bot.create({
        data: {
          spaceId,
          userId,
          name: "Grant",
          color: "ink",
          conversationMode: "private",
          thread: { create: { spaceId, userId } },
        },
        include: { thread: true },
      });
      const threadId = bot.thread!.id;
      const source = await prisma.message.create({
        data: {
          threadId,
          seq: 1,
          role: "user",
          authorUserId: userId,
          blocks: [{ kind: "text", text: "Look at the app" }],
        },
      });
      const task = await prisma.task.create({
        data: {
          spaceId,
          userId,
          botId: bot.id,
          threadId,
          prompt: "Use the computer",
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
          sourceMessageId: source.id,
        },
        select: { id: true, spaceId: true, userId: true },
      });
    });
    untouchedId = await runAsSystem("computer approval never reopened", () =>
      record({
        kind: USER_COMPUTER_SHELL_TOOL,
        status: "completed",
        createdAt: recordedAt,
        request: { command: "uptime" },
      }),
    );
  });

  afterAll(async () => {
    if (!db) return;
    try {
      await runAsSystem("remove computer grant fixture", async () => {
        if (organizationId) await prisma.organization.delete({ where: { id: organizationId } });
        if (userId) await prisma.user.delete({ where: { id: userId } });
      });
    } finally {
      await prisma.$disconnect();
      await db.pool.end();
    }
  });

  function asOwner<T>(fn: () => Promise<T>): Promise<T> {
    return runAsTenant({ spaceId: run.spaceId, userId: run.userId }, fn);
  }

  function computer(since: Date): RunContext {
    const gateway: UserDeviceGateway = {
      connected: async () => null,
      list: async () => [],
      pairedSince: async () => since,
      request: () => (async function* () {})(),
    };
    return {
      deps: { prisma, userDevices: gateway },
      run: { userId: run.userId, spaceId: run.spaceId, trigger: "user" },
    } as unknown as RunContext;
  }

  function record(data: {
    kind: string;
    status: string;
    createdAt: Date;
    grantAt?: Date | null;
    request: Prisma.InputJsonValue;
    result?: Prisma.InputJsonValue;
  }): Promise<string> {
    return prisma.externalEffect
      .create({
        data: {
          spaceId: run.spaceId,
          runId: run.id,
          idempotencyKey: randomUUID(),
          ...data,
        },
        select: { id: true },
      })
      .then((row) => row.id);
  }

  function shellGate(since: Date) {
    return asOwner(() =>
      userComputerGate(
        computer(since),
        false,
        USER_COMPUTER_SHELL_TOOL,
        { command: "hostname" },
        "ask",
      ),
    );
  }

  it("allows a reopened shell approval only while its grant instant is past the cutoff", async () => {
    const id = await runAsSystem("approved shell from the previous grant", () =>
      record({
        kind: USER_COMPUTER_SHELL_TOOL,
        status: "approved",
        createdAt: recordedAt,
        request: { command: "hostname" },
      }),
    );
    const before = await asOwner(() =>
      prisma.externalEffect.findUniqueOrThrow({
        where: { id },
        select: { createdAt: true, grantAt: true, reviewModel: true },
      }),
    );
    expect(before.grantAt).toBeNull();
    expect(before.reviewModel).toBeNull();
    expect(await shellGate(cutoff)).toBe("ask");

    const reopened = await asOwner(() =>
      reopenComputerApprovalBeforeGrant(computer(cutoff), {
        name: USER_COMPUTER_SHELL_TOOL,
        plan: "ask",
        effect: { id, createdAt: before.createdAt, grantAt: before.grantAt },
        ask: async () => "asked",
        pause: () => "paused",
        renewLease: async () => true,
      }),
    );
    expect(reopened).toEqual({ result: "asked" });
    const stored = await asOwner(() =>
      prisma.externalEffect.findUniqueOrThrow({
        where: { id },
        select: { status: true, createdAt: true, grantAt: true, reviewModel: true },
      }),
    );
    expect(stored.status).toBe("intended");
    expect(stored.createdAt).toEqual(before.createdAt);
    expect(stored.reviewModel).toBeNull();
    if (stored.grantAt === null) throw new Error("paired reopen did not record a grant instant");
    expect(stored.grantAt.getTime()).toBeGreaterThan(cutoff.getTime());

    await asOwner(() =>
      prisma.externalEffect.update({ where: { id }, data: { status: "approved" } }),
    );
    expect(await shellGate(cutoff)).toBe("allow");
    const grantAt = stored.grantAt;
    expect(await shellGate(grantAt)).toBe("ask");
    expect(await shellGate(new Date(grantAt.getTime() + 1))).toBe("ask");
    await asOwner(() => prisma.externalEffect.delete({ where: { id } }));
  });

  it("leaves grantAt null when a computer approval was never reopened", async () => {
    const row = await asOwner(() =>
      prisma.externalEffect.findUniqueOrThrow({
        where: { id: untouchedId },
        select: { grantAt: true, createdAt: true },
      }),
    );
    expect(row.grantAt).toBeNull();
    expect(row.createdAt).toEqual(recordedAt);
    expect(await shellGate(cutoff)).toBe("ask");
  });

  it("returns the current Mac screen approval past a stale grant for the same app", async () => {
    const bundleId = "com.example.App";
    const deviceId = "mac";
    const screen = (createdAt: Date, grantAt: Date | null) =>
      runAsSystem("record a screen approval", () =>
        record({
          kind: USER_COMPUTER_OBSERVE_TOOL,
          status: "completed",
          createdAt,
          grantAt,
          request: { app: "App" },
          result: { bundleId, deviceId },
        }),
      );
    await screen(recordedAt, staleGrantAt);
    const current = await screen(currentAt, null);
    const onlyStale = "com.example.OnlyStale";
    await runAsSystem("record a stale screen approval with no current grant", () =>
      record({
        kind: USER_COMPUTER_OBSERVE_TOOL,
        status: "completed",
        createdAt: recordedAt,
        grantAt: staleGrantAt,
        request: { app: "Other" },
        result: { bundleId: onlyStale, deviceId },
      }),
    );
    const lookup = (app: string) =>
      asOwner(() => screenApprovalId(prisma, run, cutoff, { bundleId: app }, { deviceId }));
    expect(await lookup(bundleId)).toBe(current);
    expect(await lookup(onlyStale)).toBeUndefined();
  });
});
