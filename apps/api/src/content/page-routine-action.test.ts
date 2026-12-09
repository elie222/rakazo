import type { Actor } from "@rakazo/contracts";
import type { PrismaClient, Routine } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterContext } from "../routes/context.js";
import { pageRoutineRevision, pageRoutineTarget } from "./page-routine-action.js";

const actor = { spaceId: "space-1", userId: "user-1", email: "a@example.test" } as Actor;
const input = { pageId: "page-1", routineId: "routine-1", version: 3 };

function fixture() {
  const page = vi.fn(async () => ({
    botId: "bot-1",
    memberUserId: null as string | null,
    currentVersion: 3,
  }));
  const routine = vi.fn(async () => ({
    id: "routine-1",
    userId: actor.userId,
    botId: "bot-1",
    memberUserId: null as string | null,
    threadId: null,
  }));
  const thread = vi.fn(async () => ({ memberUserId: null as string | null }));
  const prisma = {
    page: { findFirst: page },
    routine: { findFirst: routine },
    thread: { findFirst: thread },
  } as unknown as PrismaClient;
  const repos = {
    getBot: vi.fn(async (_, botId: string) => ({ id: botId, thread: { id: "bot-thread" } })),
  } as unknown as RouterContext["repos"];
  return {
    page,
    routine,
    thread,
    run: (options?: { replay?: boolean }) =>
      pageRoutineTarget(prisma, repos, actor, input, options),
  };
}

describe("page routine action scope", () => {
  it("allows the owner's routine in that Page's bot chat", async () => {
    const { page, thread, run } = fixture();
    await expect(run()).resolves.toMatchObject({ botId: "bot-1", threadId: "bot-thread" });
    expect(page).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "page-1",
          spaceId: actor.spaceId,
          userId: actor.userId,
          groupId: null,
          visibility: "private",
        },
      }),
    );
    expect(thread).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "bot-thread", spaceId: actor.spaceId, groupId: null }),
      }),
    );
  });

  it("does not resolve a routine if the Page changed", async () => {
    const { page, routine, run } = fixture();
    page.mockResolvedValueOnce({ botId: "bot-1", memberUserId: null, currentVersion: 4 });
    await expect(run()).rejects.toMatchObject({ message: expect.stringContaining("page changed") });
    expect(routine).not.toHaveBeenCalled();
  });

  it("still finds the owner's routine for a retried request after the Page was published again", async () => {
    const { page, run } = fixture();
    page.mockResolvedValue({ botId: "bot-1", memberUserId: null, currentVersion: 4 });
    await expect(run({ replay: true })).resolves.toMatchObject({ botId: "bot-1" });
    await expect(run()).rejects.toMatchObject({ message: expect.stringContaining("page changed") });
  });

  it.each([{ botId: "other-bot" }, { userId: "other-user" }])(
    "does not allow a routine outside the Page's scope (%j)",
    async (override) => {
      const { routine, run } = fixture();
      routine.mockResolvedValueOnce({
        id: "routine-1",
        userId: actor.userId,
        botId: "bot-1",
        memberUserId: null,
        threadId: null,
      });
      routine.mockResolvedValueOnce({
        id: "routine-1",
        userId: actor.userId,
        botId: "bot-1",
        memberUserId: null,
        threadId: null,
        ...override,
      });
      await expect(run()).rejects.toBeInstanceOf(IsolationError);
    },
  );

  it("resolves the stable Page key after restoring a routine under a new id", async () => {
    const { routine, run } = fixture();
    const saved = {
      id: "restored-routine",
      userId: actor.userId,
      botId: "bot-1",
      memberUserId: null,
      threadId: null,
    };
    routine.mockResolvedValueOnce(saved).mockResolvedValueOnce(saved);
    await expect(run()).resolves.toMatchObject({ routine: { id: "restored-routine" } });
    expect(routine).toHaveBeenNthCalledWith(1, {
      where: {
        botId: "bot-1",
        spaceId: actor.spaceId,
        userId: actor.userId,
        OR: [{ pageActionId: "routine-1" }, { id: "routine-1", pageActionId: null }],
      },
      select: { id: true },
    });
    expect(routine).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({ id: "restored-routine" }),
      }),
    );
  });

  it("accepts the owner's older routine if it resolves to the Page's private chat", async () => {
    const { page, thread, run } = fixture();
    page.mockResolvedValueOnce({ botId: "bot-1", memberUserId: actor.userId, currentVersion: 3 });
    thread.mockResolvedValueOnce({ memberUserId: actor.userId });
    await expect(run()).resolves.toMatchObject({ threadId: "bot-thread" });
  });

  it("binds consent to configuration and destination, not watch bookkeeping", () => {
    const routine = {
      name: "Check status",
      prompt: "Read the report",
      modelId: "model-a",
      watch: { kind: "url" },
      nextRunAt: new Date(0),
    } as unknown as Routine;
    const prompt = "Read the report";
    const revision = pageRoutineRevision(routine, "bot-thread", prompt);
    const polled = { ...routine, nextRunAt: new Date(5), updatedAt: new Date(5), watchState: {} };
    expect(pageRoutineRevision(polled, "bot-thread", prompt)).toBe(revision);
    expect(
      pageRoutineRevision({ ...routine, prompt: "Send a report" }, "bot-thread", prompt),
    ).not.toBe(revision);
    expect(pageRoutineRevision({ ...routine, modelId: "model-b" }, "bot-thread", prompt)).not.toBe(
      revision,
    );
    expect(pageRoutineRevision(routine, "different-thread", prompt)).not.toBe(revision);
    // The queued text includes the skills the prompt names, so editing one needs a new confirmation.
    expect(
      pageRoutineRevision(routine, "bot-thread", "Read the report with the new skill"),
    ).not.toBe(revision);
  });

  it("does not move an action into a different member chat", async () => {
    const { thread, run } = fixture();
    thread.mockResolvedValueOnce({ memberUserId: "other-user" });
    await expect(run()).rejects.toBeInstanceOf(IsolationError);
  });
});
