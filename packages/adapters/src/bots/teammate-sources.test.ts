import { describe, expect, it, vi } from "vitest";
import { loadTeammates, teammateSources } from "./teammate-sources.js";

const scope = { spaceId: "space_1", userId: "user_1" };

function stub(assigned: Array<{ botId: string; server: { name: string } }>, shared: string[]) {
  const botMcpServer = { findMany: vi.fn(async () => assigned) };
  const mcpServer = { findMany: vi.fn(async () => shared.map((name) => ({ name }))) };
  return { prisma: { botMcpServer, mcpServer } as never, botMcpServer, mcpServer };
}

describe("teammateSources", () => {
  it("merges assigned and open-to-every-bot servers per teammate, sorted and distinct", async () => {
    const { prisma } = stub(
      [
        { botId: "b_1", server: { name: "Hevy" } },
        { botId: "b_1", server: { name: "Calendar" } },
        { botId: "b_2", server: { name: "Calendar" } },
      ],
      ["Calendar", "Search"],
    );
    const sources = await teammateSources(prisma, scope, ["b_1", "b_2", "b_3"]);
    expect(sources.get("b_1")).toEqual(["Calendar", "Hevy", "Search"]);
    expect(sources.get("b_2")).toEqual(["Calendar", "Search"]);
    expect(sources.get("b_3")).toEqual(["Calendar", "Search"]);
  });

  it("reads only names, for enabled servers this person may use, for the listed bots", async () => {
    const { prisma, botMcpServer, mcpServer } = stub([], []);
    await teammateSources(prisma, scope, ["b_1"]);
    expect(botMcpServer.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          ...scope,
          botId: { in: ["b_1"] },
          server: expect.objectContaining({ enabled: true }),
        }),
        select: { botId: true, server: { select: { name: true } } },
      }),
    );
    expect(mcpServer.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ enabled: true, allBots: true }),
        select: { name: true },
      }),
    );
  });

  it("does not query when there are no teammates", async () => {
    const { prisma, botMcpServer } = stub([], []);
    expect((await teammateSources(prisma, scope, [])).size).toBe(0);
    expect(botMcpServer.findMany).not.toHaveBeenCalled();
  });
});

describe("loadTeammates", () => {
  it("returns the other bots with their sources", async () => {
    const bot = {
      findMany: vi.fn(async () => [{ id: "b_1", name: "Coach", description: "Training" }]),
    };
    const { prisma } = stub([{ botId: "b_1", server: { name: "Hevy" } }], []);
    const teammates = await loadTeammates({ ...(prisma as object), bot } as never, scope, "me", 40);
    expect(teammates).toEqual([
      { id: "b_1", name: "Coach", description: "Training", sources: ["Hevy"] },
    ]);
    expect(bot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ spaceId: "space_1", id: { not: "me" } }),
        take: 40,
      }),
    );
  });
});
