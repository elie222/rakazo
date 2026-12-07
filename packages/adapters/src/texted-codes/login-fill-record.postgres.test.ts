import type { PrismaClient } from "@rakazo/db";
import { asSystem, bootstrapUserSpace, createDb } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordLoginFills } from "./login-fill-record.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;
const ORIGIN = "https://login.finch.example.test";

describePostgres("recordLoginFills (PostgreSQL)", () => {
  const userId = `fill-user-${process.pid}-${Date.now()}`;
  let prisma: PrismaClient;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = asSystem(db.prisma);
    await prisma.user.create({
      data: { id: userId, name: userId, email: `${userId}@example.test`, labs: ["texted_codes"] },
    });
    close = async () => {
      await prisma.user.deleteMany({ where: { id: userId } });
      await db.prisma.$disconnect();
      await db.pool.end();
    };
  });
  afterAll(async () => close?.());

  it("records a saved login typed in full while the person's relay is paired", async () => {
    const { spaceId } = await bootstrapUserSpace(prisma, { id: userId });
    const bot = await prisma.bot.create({
      data: { spaceId, userId, name: "Scout", color: "blue" },
    });
    const thread = await prisma.thread.create({ data: { spaceId, botId: bot.id, userId } });
    const task = await prisma.task.create({
      data: {
        spaceId,
        userId,
        botId: bot.id,
        threadId: thread.id,
        prompt: "Sign in.",
        status: "running",
      },
    });
    const run = await prisma.run.create({
      data: {
        spaceId,
        userId,
        botId: bot.id,
        threadId: thread.id,
        taskId: task.id,
        status: "running",
        trigger: "user",
      },
    });
    await prisma.textedCodeRelay.create({
      data: { id: `tcr_${userId}`, userId, keySecretId: `key-${userId}` },
    });
    const labels = ["Username", "Password"];
    await recordLoginFills(
      prisma,
      { id: run.id, userId, spaceId, botId: bot.id },
      { actions: [], executionId: "exec-1", filledAt: new Date() },
      labels.map((label, index) => ({
        origin: ORIGIN,
        index,
        used: { id: "login-1", kind: "login" },
        filled: { label, labels },
      })),
      { completed: 2 },
    );
    expect(
      await prisma.runLoginFill.findMany({
        where: { runId: run.id },
        select: { origin: true, complete: true },
      }),
    ).toEqual([{ origin: ORIGIN, complete: true }]);
  });
});
