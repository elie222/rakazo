import { describe, expect, it } from "vitest";
import { businessComputerSharedWithOthers } from "./business-chats.js";

function db(
  spaceMembers: Array<{ userId: string; role: string }>,
  botMembers: Array<{ userId: string }> = [],
) {
  return {
    spaceMember: {
      findMany: async ({ where }: { where: { userId: { not: string } } }) =>
        spaceMembers.filter((member) => member.userId !== where.userId.not),
    },
    botMember: {
      findFirst: async ({ where }: { where: { userId: { not: string } } }) =>
        botMembers.find((member) => member.userId !== where.userId.not) ? { id: "bm-1" } : null,
    },
  };
}

const bot = { id: "bot-1", spaceId: "space-1", access: "space", computer: { scope: "bot" } };

describe("businessComputerSharedWithOthers", () => {
  it("allows the computer in a solo Space", async () => {
    const prisma = db([{ userId: "alice", role: "owner" }]);
    expect(await businessComputerSharedWithOthers(prisma as never, bot, "alice")).toBe(false);
    expect(
      await businessComputerSharedWithOthers(
        prisma as never,
        { ...bot, computer: { scope: "team" } },
        "alice",
      ),
    ).toBe(false);
  });

  it("blocks a Space-wide bot or team computer when the Space has other members", async () => {
    const prisma = db([
      { userId: "alice", role: "owner" },
      { userId: "bob", role: "member" },
    ]);
    expect(await businessComputerSharedWithOthers(prisma as never, bot, "alice")).toBe(true);
    expect(
      await businessComputerSharedWithOthers(
        prisma as never,
        { ...bot, access: "selected", computer: { scope: "team" } },
        "alice",
      ),
    ).toBe(true);
  });

  it("allows a restricted bot owned by the sole Space owner with no other bot members", async () => {
    const prisma = db([
      { userId: "alice", role: "owner" },
      { userId: "bob", role: "member" },
    ]);
    expect(
      await businessComputerSharedWithOthers(
        prisma as never,
        { ...bot, access: "selected" },
        "alice",
      ),
    ).toBe(false);
  });

  it("blocks a restricted bot when another Space owner or bot member can reach it", async () => {
    const withBotMember = db(
      [
        { userId: "alice", role: "owner" },
        { userId: "bob", role: "member" },
      ],
      [{ userId: "bob" }],
    );
    expect(
      await businessComputerSharedWithOthers(
        withBotMember as never,
        { ...bot, access: "selected" },
        "alice",
      ),
    ).toBe(true);

    const memberOwned = db([
      { userId: "alice", role: "owner" },
      { userId: "bob", role: "member" },
    ]);
    expect(
      await businessComputerSharedWithOthers(
        memberOwned as never,
        { ...bot, access: "selected" },
        "bob",
      ),
    ).toBe(true);
  });
});
