import { describe, expect, it, vi } from "vitest";
import {
  botAudience,
  botVisibleWhere,
  canSeeBot,
  groupVisibleWhere,
  sameAudience,
  sameAudienceWhere,
  ticketVisibleWhere,
  visibleChatRecipients,
} from "./bot-visibility.js";

describe("bot visibility predicates", () => {
  it("matches Space-wide bots, creator, explicit members, and Space owners", () => {
    expect(botVisibleWhere("user-1")).toEqual({
      OR: [
        { access: "space" },
        { userId: "user-1" },
        { members: { some: { userId: "user-1" } } },
        { space: { memberships: { some: { userId: "user-1", role: { contains: "owner" } } } } },
      ],
    });
  });

  it("hides a group unless every member bot is visible to the viewer", () => {
    expect(groupVisibleWhere("user-1")).toEqual({
      members: { every: { bot: botVisibleWhere("user-1") } },
    });
  });

  it("hides tickets assigned to invisible bots while keeping unassigned tickets visible", () => {
    expect(ticketVisibleWhere("user-1")).toEqual({
      OR: [{ assigneeBotId: null }, { assigneeBot: { is: botVisibleWhere("user-1") } }],
    });
  });

  it("returns true for canSeeBot when the bot matches the visibility filter", async () => {
    const findFirst = vi.fn(async () => ({ id: "bot-1" }));
    await expect(
      canSeeBot({ bot: { findFirst } } as never, { spaceId: "space-1", userId: "user-1" }, "bot-1"),
    ).resolves.toBe(true);
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: "bot-1", spaceId: "space-1", ...botVisibleWhere("user-1") },
      select: { id: true },
    });
  });

  it("returns the exact audience and closed sameAudienceWhere for a selected bot", async () => {
    const prisma = {
      bot: {
        findUnique: vi.fn(async () => ({
          spaceId: "space-1",
          access: "selected",
          userId: "user-creator",
          members: [{ userId: "user-alice" }],
        })),
      },
      spaceMember: {
        findMany: vi.fn(async () => [{ userId: "user-owner" }, { userId: "user-creator" }]),
      },
    };

    const audience = await botAudience(prisma as never, "bot-1");
    expect(audience).toEqual(["user-creator", "user-alice", "user-owner"]);

    const where = await sameAudienceWhere(prisma as never, "bot-1");
    expect(where).toEqual({
      access: "selected",
      userId: { in: ["user-creator", "user-alice", "user-owner"] },
      members: { every: { userId: { in: ["user-creator", "user-alice", "user-owner"] } } },
      AND: [
        botVisibleWhere("user-creator"),
        botVisibleWhere("user-alice"),
        botVisibleWhere("user-owner"),
      ],
    });
  });

  it("returns access: space from sameAudienceWhere for a Space-wide bot", async () => {
    const prisma = {
      bot: {
        findUnique: vi.fn(async () => ({
          spaceId: "space-1",
          access: "space",
          userId: "user-creator",
          members: [],
        })),
      },
      spaceMember: { findMany: vi.fn() },
    };

    await expect(sameAudienceWhere(prisma as never, "bot-1")).resolves.toEqual({
      access: "space",
    });
    expect(prisma.spaceMember.findMany).not.toHaveBeenCalled();
  });

  it("requires every bot in sameAudience to agree in the SQL check", async () => {
    const $queryRaw = vi.fn(async () => [{ ok: false }]);
    await expect(sameAudience({ $queryRaw } as never, ["bot-a", "bot-b"], "bot-c")).resolves.toBe(
      false,
    );
    expect($queryRaw).toHaveBeenCalledTimes(1);
  });

  it("filters visibleChatRecipients through bot and group visibility", async () => {
    const allowedUsers = new Set(["u-creator", "u-alice", "u-owner"]);
    const prisma = {
      bot: {
        findFirst: vi.fn(async ({ where }: { where: { OR: Array<{ userId?: string }> } }) => {
          const userId = where.OR.find((clause) => clause.userId)?.userId;
          return userId && allowedUsers.has(userId) ? { id: "bot-1" } : null;
        }),
      },
      chatGroup: {
        findFirst: vi.fn(
          async ({
            where,
          }: {
            where: { members: { every: { bot: { OR: Array<{ userId?: string }> } } } };
          }) => {
            const userId = where.members.every.bot.OR.find((clause) => clause.userId)?.userId;
            return userId && allowedUsers.has(userId) ? { id: "group-1" } : null;
          },
        ),
      },
    };

    await expect(
      visibleChatRecipients(prisma as never, "space-1", { groupId: null, botId: "bot-1" }, [
        "u-alice",
        "u-bob",
        "u-owner",
      ]),
    ).resolves.toEqual(["u-alice", "u-owner"]);

    await expect(
      visibleChatRecipients(prisma as never, "space-1", { groupId: "group-1", botId: "bot-1" }, [
        "u-creator",
        "u-bob",
        "u-alice",
      ]),
    ).resolves.toEqual(["u-creator", "u-alice"]);
  });
});
