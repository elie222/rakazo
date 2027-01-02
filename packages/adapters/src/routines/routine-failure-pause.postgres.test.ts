import { randomUUID } from "node:crypto";
import {
  COMPUTER_ALLOWANCE_USED_ERROR,
  COMPUTER_OWN_ACCOUNT_ERROR,
  COMPUTER_PROVIDER_UNAVAILABLE_ERROR,
  COMPUTER_START_FAILED_ERROR,
} from "@rakazo/contracts";
import { MODEL_CREDITS_EXHAUSTED_ERROR, MODEL_SIGN_IN_EXPIRED_ERROR } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  failurePausedRunErrors,
  pauseRoutineAfterRepeatedFailures,
  ROUTINE_FAILURE_PAUSE_AFTER,
  resumeCreditPausedRoutines,
} from "./routine-failure-pause.js";

const url = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE === "1" && url ? describe : describe.skip;

const TIMEOUT = "Request timed out.";

describePostgres("pausing a routine whose runs keep failing (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let identity: { userId: string; spaceId: string; botId: string; threadId: string };
  const address = `routine-failure-pause-${randomUUID()}@rakazo.test`;

  beforeAll(async () => {
    db = createDb(url!);
    system = asSystem(db.prisma);
    const { userId, spaceId, botId, threadId } = await runAsSystem(
      "routine failure pause fixture",
      () => provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
    identity = { userId, spaceId, botId, threadId };
  });

  afterAll(async () => {
    if (identity) {
      await system.messagingIdentity.deleteMany({ where: { address } });
      await system.organization.deleteMany({ where: { id: identity.spaceId } });
      await system.user.deleteMany({ where: { id: identity.userId } });
    }
    if (db) {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  async function fixture() {
    const routine = await system.routine.create({
      data: {
        ...identity,
        name: "Every minute",
        prompt: "fixture",
        crons: ["* * * * *"],
        active: true,
        nextRunAt: new Date(Date.now() + 60_000),
      },
    });
    const deps = {
      prisma: system,
      events: { notify: vi.fn(async () => undefined), publishSpaceChange: vi.fn() },
    };
    let at = Date.now() - 60 * 60_000;
    const record = async (
      status: "completed" | "failed" | "cancelled",
      error?: string,
      createdAt?: Date,
    ) => {
      at += 60_000;
      await system.run.create({
        data: {
          ...identity,
          routineId: routine.id,
          prompt: "fixture",
          trigger: "routine",
          status,
          error: error ?? null,
          createdAt: createdAt ?? new Date(at),
        },
      });
    };
    const fail = async (error = TIMEOUT) => {
      await record("failed", error);
      await pauseRoutineAfterRepeatedFailures(
        deps,
        { ...identity, routineId: routine.id },
        new Date(at),
      );
    };
    const read = () =>
      system.routine.findUniqueOrThrow({
        where: { id: routine.id },
        select: { active: true, nextRunAt: true },
      });
    const botMessages = () =>
      system.message.count({ where: { threadId: identity.threadId, role: "bot" } });
    const before = await botMessages();
    const pauseMessages = async () => (await botMessages()) - before;
    const lastPauseMessage = async () => {
      const message = await system.message.findFirstOrThrow({
        where: { threadId: identity.threadId, role: "bot" },
        orderBy: { seq: "desc" },
        select: { blocks: true },
      });
      return JSON.stringify(message.blocks);
    };
    return { routine, deps, record, fail, read, pauseMessages, lastPauseMessage };
  }

  it("pauses once after consecutive failures and says why", async () => {
    const { deps, fail, read, pauseMessages } = await fixture();
    for (let index = 1; index < ROUTINE_FAILURE_PAUSE_AFTER; index += 1) await fail();
    expect(await read()).toMatchObject({ active: true });

    await fail();
    expect(await read()).toEqual({ active: false, nextRunAt: null });
    expect(deps.events.publishSpaceChange).toHaveBeenCalledTimes(1);
    expect(await pauseMessages()).toBe(1);

    await fail();
    expect(await pauseMessages()).toBe(1);
  });

  it("starts over after a success", async () => {
    const { fail, record, read } = await fixture();
    for (let index = 1; index < ROUTINE_FAILURE_PAUSE_AFTER; index += 1) await fail();
    await record("completed");
    for (let index = 1; index < ROUTINE_FAILURE_PAUSE_AFTER; index += 1) await fail();
    expect(await read()).toMatchObject({ active: true });
    await fail();
    expect(await read()).toMatchObject({ active: false });
  });

  it("skips cancelled runs and does not count failures of the deployment", async () => {
    const { fail, record, read } = await fixture();
    for (let index = 1; index < ROUTINE_FAILURE_PAUSE_AFTER; index += 1) {
      await fail();
      await record("cancelled");
    }
    await record("failed", COMPUTER_START_FAILED_ERROR);
    await fail();
    expect(await read()).toMatchObject({ active: true });
  });

  it("does not count a different failure toward the streak", async () => {
    const { fail, record, read } = await fixture();
    for (let index = 1; index < ROUTINE_FAILURE_PAUSE_AFTER; index += 1) {
      await record("failed", "TypeError: Cannot read properties of undefined");
    }
    await fail();
    expect(await read()).toMatchObject({ active: true });
  });

  it("counts a fresh streak once the routine is turned back on", async () => {
    const { routine, fail, read, pauseMessages } = await fixture();
    for (let index = 0; index < ROUTINE_FAILURE_PAUSE_AFTER; index += 1) await fail();
    expect(await read()).toMatchObject({ active: false });

    await system.routine.update({ where: { id: routine.id }, data: { active: true } });
    for (let index = 1; index < ROUTINE_FAILURE_PAUSE_AFTER; index += 1) await fail();
    expect(await read()).toMatchObject({ active: true });
    await fail();
    expect(await read()).toMatchObject({ active: false });
    expect(await pauseMessages()).toBe(2);
  });

  it("reports a failed test after an unmarked pause without reviving earlier errors", async () => {
    const { routine, record } = await fixture();
    const off = await system.routine.update({
      where: { id: routine.id },
      data: { active: false, failurePausedAt: new Date(), failurePaused: false },
    });
    const errors = () => failurePausedRunErrors(system, [off]);
    await record("failed", TIMEOUT, new Date(off.updatedAt.getTime() - 1));
    expect(await errors()).toEqual(new Map());
    await record("failed", TIMEOUT, new Date(off.updatedAt.getTime() + 1));
    expect((await errors()).has(off.id)).toBe(true);
    await record("completed", undefined, new Date(off.updatedAt.getTime() + 2));
    expect(await errors()).toEqual(new Map());
  });

  it("stops reading as paused by failures once turned back on", async () => {
    const { routine, fail } = await fixture();
    for (let index = 0; index < ROUTINE_FAILURE_PAUSE_AFTER; index += 1) await fail();
    const lastRunErrors = async () =>
      failurePausedRunErrors(system, await system.routine.findMany({ where: { id: routine.id } }));
    expect((await lastRunErrors()).has(routine.id)).toBe(true);

    await system.routine.update({ where: { id: routine.id }, data: { active: true } });
    await system.routine.update({ where: { id: routine.id }, data: { active: false } });
    expect(await lastRunErrors()).toEqual(new Map());
  });

  it("pauses on the first failure when the model sign-in expired", async () => {
    const { deps, fail, read, pauseMessages } = await fixture();
    await fail(MODEL_SIGN_IN_EXPIRED_ERROR);
    expect(await read()).toEqual({ active: false, nextRunAt: null });
    expect(deps.events.publishSpaceChange).toHaveBeenCalledTimes(1);
    expect(await pauseMessages()).toBe(1);

    await fail(MODEL_SIGN_IN_EXPIRED_ERROR);
    expect(await pauseMessages()).toBe(1);
  });

  it.each([COMPUTER_ALLOWANCE_USED_ERROR, MODEL_CREDITS_EXHAUSTED_ERROR])(
    "pauses immediately and resumes on top-up for %s",
    async (error) => {
      const { routine, deps, fail, read, pauseMessages, lastPauseMessage } = await fixture();
      await fail(error);
      expect(await read()).toEqual({ active: false, nextRunAt: null });
      expect(deps.events.publishSpaceChange).toHaveBeenCalledTimes(1);
      expect(await pauseMessages()).toBe(1);
      expect(await lastPauseMessage()).not.toContain("runs failed");

      await fail(error);
      expect(await pauseMessages()).toBe(1);

      const space = await system.space.findUniqueOrThrow({
        where: { id: routine.spaceId },
        select: { organizationId: true },
      });
      const enqueue = vi.fn(async () => undefined);
      const resumed = await resumeCreditPausedRoutines(
        { ...deps, jobs: { enqueue } },
        space.organizationId,
      );
      expect(resumed).toBe(1);
      const after = await read();
      expect(after.active).toBe(true);
      expect(after.nextRunAt).not.toBeNull();
      expect(enqueue).toHaveBeenCalledTimes(1);
    },
  );

  it("pauses on the first failure when the person's own provider account is refused", async () => {
    const { routine, deps, fail, read, pauseMessages, lastPauseMessage } = await fixture();
    await fail(COMPUTER_OWN_ACCOUNT_ERROR);
    expect(await read()).toEqual({ active: false, nextRunAt: null });
    expect(deps.events.publishSpaceChange).toHaveBeenCalledTimes(1);
    expect(await pauseMessages()).toBe(1);
    expect(await lastPauseMessage()).toContain("needs an active plan or more credit");

    // Adding Rakazo credit does not pay their provider, so only they bring the routine back.
    const space = await system.space.findUniqueOrThrow({
      where: { id: routine.spaceId },
      select: { organizationId: true },
    });
    const resumed = await resumeCreditPausedRoutines(
      { ...deps, jobs: { enqueue: vi.fn(async () => undefined) } },
      space.organizationId,
    );
    expect(resumed).toBe(0);
    expect(await read()).toEqual({ active: false, nextRunAt: null });

    await fail(COMPUTER_OWN_ACCOUNT_ERROR);
    expect(await pauseMessages()).toBe(1);
  });

  it("leaves the routine on while the deployment's own provider account is refused", async () => {
    const { fail, read, pauseMessages } = await fixture();
    for (let index = 0; index <= ROUTINE_FAILURE_PAUSE_AFTER; index += 1) {
      await fail(COMPUTER_PROVIDER_UNAVAILABLE_ERROR);
    }
    expect(await read()).toMatchObject({ active: true });
    expect(await pauseMessages()).toBe(0);
  });
});
