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

  it("records a saved login typed in full while the relay is paired, and drops old records", async () => {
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
    // Records from more than an hour ago, which no card can follow any more, go.
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    await prisma.runLoginFill.create({
      data: {
        runId: run.id,
        userId,
        spaceId,
        vaultCredentialId: "login-0",
        origin: ORIGIN,
        executionId: "exec-0",
        filledAt: old,
      },
    });
    await prisma.runBrowserAct.create({
      data: { runId: run.id, userId, spaceId, executionId: "exec-0", kinds: ["click"], at: old },
    });
    const labels = ["Username", "Password"];
    await recordLoginFills(
      prisma,
      // The computer the call ran on, which in a private chat is not the bot's own.
      { id: run.id, userId, spaceId, computerId: "computer-member" },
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
        select: { origin: true, complete: true, computerId: true },
      }),
    ).toEqual([{ origin: ORIGIN, complete: true, computerId: "computer-member" }]);
    expect(await prisma.runBrowserAct.count({ where: { runId: run.id, at: old } })).toBe(0);
  });
});
