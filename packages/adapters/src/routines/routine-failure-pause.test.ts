import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  pauseRoutineAfterRepeatedFailures,
  ROUTINE_FAILURE_PAUSE_AFTER,
} from "./routine-failure-pause.js";

describe("pauseRoutineAfterRepeatedFailures visibility", () => {
  it("pauses without posting to the bot chat when the owner can no longer see the bot", async () => {
    const failures = Array.from({ length: ROUTINE_FAILURE_PAUSE_AFTER }, () => ({
      status: "failed",
      error: "Request timed out.",
    }));
    const routine = {
      active: true,
      userId: "user-revoked",
      name: "Secret monitor",
      failurePausedAt: null,
      threadId: null,
      spaceId: "space-1",
    };
    const update = vi.fn(async () => ({}));
    const createMessage = vi.fn();
    const botFindFirst = vi.fn(async () => null);
    const botFindUnique = vi.fn(async () => ({ thread: { id: "bot-thread-1" } }));
    const tx = {
      $queryRaw: vi.fn(async () => [{ id: "routine-1" }]),
      routine: {
        findUnique: vi.fn(async () => routine),
        update,
      },
      run: { findMany: vi.fn(async () => failures) },
    };
    const prisma = {
      routine: { findUnique: vi.fn(async () => routine) },
      run: { findMany: vi.fn(async () => failures) },
      bot: { findFirst: botFindFirst, findUnique: botFindUnique },
      message: { create: createMessage },
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    } as unknown as PrismaClient;

    await pauseRoutineAfterRepeatedFailures(
      {
        prisma,
        events: { notify: vi.fn(async () => undefined), publishSpaceChange: vi.fn() },
      },
      { routineId: "routine-1", userId: "user-revoked", spaceId: "space-1", botId: "bot-1" },
    );

    expect(update).toHaveBeenCalledOnce();
    expect(botFindFirst).toHaveBeenCalledOnce();
    expect(botFindUnique).not.toHaveBeenCalled();
    expect(createMessage).not.toHaveBeenCalled();
  });
});
