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
  sourceMessage: { role: "user", authorUserId: "member" },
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
  for (const trigger of ["messaging", "reaction"]) {
    findRun.mockResolvedValue({ ...run, trigger });
    expect(await ownerCliRun(db, request, run.userId)).toBe(true);
    findRun.mockResolvedValue({ ...run, trigger, sourceMessage: null });
    expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  }
  findRun.mockResolvedValue({
    ...run,
    trigger: "follow_up",
    sourceMessage: { role: "bot", authorUserId: null },
  });
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  for (const trigger of ["created", "skill"]) {
    findRun.mockResolvedValue({ ...run, trigger, sourceMessage: null });
    expect(await ownerCliRun(db, request, run.userId)).toBe(true);
  }
  findRun.mockResolvedValue({ ...run, trigger: "call_end", sourceMessage: null });
  expect(await ownerCliRun(db, request, run.userId)).toBe(true);
  findRun.mockResolvedValue({
    ...run,
    trigger: "call_end",
    sourceMessage: { authorUserId: "other" },
  });
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
});

it("binds compaction and page revisions to the member who requested them", async () => {
  const thread = vi.fn().mockResolvedValue({ id: request.threadId });
  const revision = vi.fn().mockResolvedValueOnce({ id: "revision" }).mockResolvedValue(null);
  const db = {
    thread: { findFirst: thread },
    pageRevisionRequest: { findFirst: revision },
  } as unknown as PrismaClient;
  const compact = {
    ...request,
    auxiliaryResource: {
      kind: "compaction" as const,
      requesterId: run.userId,
      spaceId: run.spaceId,
    },
  };
  expect(await ownerCliRun(db, compact, "other")).toBe(false);
  expect(thread).not.toHaveBeenCalled();
  expect(await ownerCliRun(db, compact, run.userId)).toBe(true);
  expect(thread.mock.calls[0]?.[0].where.space.memberships.some.userId).toBe(run.userId);
  const page = {
    ...request,
    auxiliaryResource: { kind: "pageRevision" as const, requestId: "revision" },
  };
  expect(await ownerCliRun(db, page, run.userId)).toBe(true);
  expect(revision.mock.calls[0]?.[0].where).toMatchObject({
    id: "revision",
    requesterId: run.userId,
    comment: { page: { userId: run.userId, botId: run.botId } },
  });
  expect(await ownerCliRun(db, page, "other")).toBe(false);
});
