import { createThreadEvents, finishQueryTiming, withQueryTiming } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  fakeJobs,
  phoneCallFixture,
  postgresOnly,
} from "../phone-calls/phone-call.test-support.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import { returnHelperOutcome, startBackgroundHelper } from "./background-helpers.js";
import { runningHelpers, stopBackgroundHelper } from "./running-helpers.js";

const postgres = postgresOnly ? describe : describe.skip;

postgres("stopping a background helper (PostgreSQL)", () => {
  const db = phoneCallFixture();
  afterAll(() => db.close());
  let ctx: RunContext;
  let chat: { threadId: string; botId: string };

  beforeAll(async () => {
    const { prisma, fixture } = db;
    const seeded = await db.seed();
    chat = { threadId: seeded.threadId, botId: seeded.botId };
    ctx = await fixture(
      async () =>
        ({
          deps: { prisma, events: createThreadEvents(prisma), jobs: fakeJobs(), sandbox: {} },
          run: await prisma.run.findUniqueOrThrow({ where: { id: seeded.id } }),
          runId: seeded.id,
          bot: await prisma.bot.findUniqueOrThrow({ where: { id: seeded.botId } }),
          thread: await prisma.thread.findUniqueOrThrow({ where: { id: seeded.threadId } }),
          secrets: ["s3cret-value"],
          state: { outsideText: "" },
        }) as unknown as RunContext,
    );
  });

  async function start(name: string) {
    const started = await startBackgroundHelper(ctx, {
      name,
      task: `${name} task`,
      instructions: "",
      modelProvider: "",
      modelId: "",
      executionId: name,
      effectKey: name,
    });
    if (!("id" in started) || !started.id) throw new Error("The helper did not start");
    const run = await db.prisma.run.findFirstOrThrow({ where: { sourceMessageId: started.id } });
    return { id: started.id, run };
  }

  it("stops only the named one and reports what it had already done", () =>
    db.fixture(async () => {
      const flights = await start("Flights");
      const mail = await start("Mail");
      await withQueryTiming(async () => {
        expect(await runningHelpers(db.prisma, chat)).toEqual([
          { id: flights.id, name: "Flights", task: "Flights task" },
          { id: mail.id, name: "Mail", task: "Mail task" },
        ]);
        expect(finishQueryTiming()?.["run.setup_driver_calls"]).toBe(1);
      });
      expect(await runningHelpers(db.prisma, { ...chat, threadId: mail.run.threadId })).toEqual([]);
      expect(await runningHelpers(db.prisma, { ...chat, botId: "another-bot" })).toEqual([]);
      await db.prisma.externalEffect.createMany({
        data: (["completed", "executing", "denied"] as const).map((status) => ({
          spaceId: mail.run.spaceId,
          runId: mail.run.id,
          kind: `send_email_${status}`,
          idempotencyKey: `${mail.run.id}-${status}`,
          status,
          request: { to: "ania@example.com", body: "s3cret-value" },
        })),
      });

      const stopped = await stopBackgroundHelper(ctx, mail.id);
      expect(stopped).toMatchObject({
        stopped: true,
        already_done: expect.arrayContaining([
          expect.objectContaining({ tool: "send_email_completed", finished: true }),
          expect.objectContaining({ tool: "send_email_executing", finished: false }),
        ]),
      });
      expect(stopped).toHaveProperty("already_done.length", 2);
      expect(JSON.stringify(stopped)).not.toContain("s3cret-value");
      // Its requests may repeat what it read, so outsideText captures them for Auto Review.
      expect(ctx.state.outsideText).toContain("ania@example.com");
      expect(await runningHelpers(db.prisma, chat)).toEqual([
        { id: flights.id, name: "Flights", task: "Flights task" },
      ]);

      // A retried call still tells what the stopped helper did.
      expect(await stopBackgroundHelper(ctx, mail.id)).toEqual(stopped);
      const wrongId = await stopBackgroundHelper(ctx, "mail");
      expect(wrongId).toMatchObject({ error: expect.stringContaining(flights.id) });
    }));

  it("says that a helper finished instead of claiming to have stopped it", () =>
    db.fixture(async () => {
      const done = await start("Weather");
      await db.prisma.run.update({ where: { id: done.run.id }, data: { status: "completed" } });
      await returnHelperOutcome(ctx.deps, done.run, { status: "completed", text: "Sunny." });
      expect(await stopBackgroundHelper(ctx, done.id)).toMatchObject({ stopped: false });
    }));
});
