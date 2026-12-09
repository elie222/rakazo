import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { BACKGROUND_HELPER_TRIGGER } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { ownerCliRun } from "./owner-cli-run.js";

const request = { runId: "run", botId: "bot", threadId: "thread" } as AgentRunRequest;
const run = {
  id: request.runId,
  spaceId: "space",
  botId: request.botId,
  userId: "member",
  sourceMessage: { authorUserId: "member" },
  trigger: "user",
  routineId: "routine",
};

it("rechecks the routine and its owner, and rejects delegation without an origin", async () => {
  const findRun = vi.fn().mockResolvedValue({ ...run, trigger: "routine" });
  const findRoutine = vi.fn().mockResolvedValueOnce({ id: run.routineId }).mockResolvedValue(null);
  const db = {
    run: { findFirst: findRun },
    routine: { findFirst: findRoutine },
  } as unknown as PrismaClient;
  expect(await ownerCliRun(db, request, run.userId)).toBe(true);
  expect(findRun.mock.calls[0]?.[0].where).toMatchObject({
    userId: run.userId,
    space: { memberships: { some: { userId: run.userId } } },
  });
  expect(findRoutine.mock.calls[0]?.[0].where).toEqual({
    spaceId: run.spaceId,
    userId: run.userId,
    botId: run.botId,
    id: run.routineId,
  });
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  findRun.mockResolvedValue({
    ...run,
    trigger: BACKGROUND_HELPER_TRIGGER,
    delegatedFromRunId: null,
  });
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  findRun.mockResolvedValue({ ...run, sourceMessage: { authorUserId: "other" } });
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
});
