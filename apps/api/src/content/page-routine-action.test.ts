import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterContext } from "../routes/context.js";
import { pageRoutineTarget } from "./page-routine-action.js";

const actor = { spaceId: "space-1", userId: "user-1", email: "a@example.test" } as Actor;
const input = { pageId: "page-1", routineId: "routine-1", version: 3 };

function fixture() {
  const page = vi.fn(async () => ({
    botId: "bot-1",
    memberUserId: null as string | null,
    currentVersion: 3,
  }));
  const routine = vi.fn(async () => ({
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
  return { page, routine, thread, run: () => pageRoutineTarget(prisma, repos, actor, input) };
}

describe("page routine action scope", () => {
  it("allows the owner's routine in that Page's bot chat", async () => {
    const { page, thread, run } = fixture();
    await expect(run()).resolves.toMatchObject({ botId: "bot-1", threadId: "bot-thread" });
    expect(page).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "page-1", spaceId: actor.spaceId, userId: actor.userId, groupId: null },
      }),
    );
    expect(thread).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "bot-thread", spaceId: actor.spaceId, groupId: null },
      }),
    );
  });

  it("does not resolve a routine if the Page changed", async () => {
    const { page, routine, run } = fixture();
    page.mockResolvedValueOnce({ botId: "bot-1", memberUserId: null, currentVersion: 4 });
    await expect(run()).rejects.toMatchObject({ message: expect.stringContaining("page changed") });
    expect(routine).not.toHaveBeenCalled();
  });

  it.each([{ botId: "other-bot" }, { userId: "other-user" }])(
    "does not allow a routine outside the Page's scope (%j)",
    async (override) => {
      const { routine, run } = fixture();
      routine.mockResolvedValueOnce({
        userId: actor.userId,
        botId: "bot-1",
        memberUserId: null,
        threadId: null,
        ...override,
      });
      await expect(run()).rejects.toBeInstanceOf(IsolationError);
    },
  );

  it("does not move an action into a different member chat", async () => {
    const { thread, run } = fixture();
    thread.mockResolvedValueOnce({ memberUserId: "other-user" });
    await expect(run()).rejects.toBeInstanceOf(IsolationError);
  });
});
