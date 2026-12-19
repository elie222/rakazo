import { describe, expect, it, vi } from "vitest";
import { loadTeammates, teammateSources } from "./teammate-sources.js";

const scope = { spaceId: "space_1", userId: "user_1" };

type ServerFields = {
  id?: string;
  name: string;
  slug?: string;
  organizationId?: string | null;
};

function serverOf(
  server: ServerFields,
  fallbackId: string,
): {
  id: string;
  name: string;
  slug: string;
  organizationId: string | null;
} {
  return {
    id: server.id ?? fallbackId,
    name: server.name,
    slug: server.slug ?? server.name.toLowerCase(),
    organizationId: server.organizationId ?? null,
  };
}

function stub(
  assigned: Array<{
    botId: string;
    allowAllTools?: boolean;
    allowedTools?: unknown;
    server: ServerFields;
  }>,
  shared: Array<string | ServerFields>,
) {
  const assignedRows = assigned.map((row, index) => ({
    botId: row.botId,
    allowAllTools: row.allowAllTools ?? true,
    allowedTools: row.allowedTools ?? [],
    server: serverOf(row.server, `assigned_${index}`),
  }));
  const sharedRows = shared.map((row, index) =>
    serverOf(typeof row === "string" ? { name: row } : row, `shared_${index}`),
  );
  const botMcpServer = { findMany: vi.fn(async () => assignedRows) };
  const mcpServer = { findMany: vi.fn(async () => sharedRows) };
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

  it("reads only identity and permission fields, for enabled servers this person may use, for the listed bots", async () => {
    const { prisma, botMcpServer, mcpServer } = stub([], []);
    await teammateSources(prisma, scope, ["b_1"]);
    expect(botMcpServer.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          ...scope,
          botId: { in: ["b_1"] },
          server: expect.objectContaining({ enabled: true }),
        }),
        select: {
          botId: true,
          allowAllTools: true,
          allowedTools: true,
          server: { select: { id: true, name: true, slug: true, organizationId: true } },
        },
      }),
    );
    expect(mcpServer.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ enabled: true, allBots: true }),
        select: { id: true, name: true, slug: true, organizationId: true },
      }),
    );
  });

  it("omits an assignment that permits no tools", async () => {
    const { prisma } = stub(
      [
        { botId: "b_1", allowAllTools: false, allowedTools: [], server: { name: "Locked" } },
        {
          botId: "b_1",
          allowAllTools: false,
          allowedTools: ["list_workouts"],
          server: { name: "Hevy" },
        },
      ],
      ["Search"],
    );
    expect((await teammateSources(prisma, scope, ["b_1"])).get("b_1")).toEqual(["Hevy", "Search"]);
  });

  it("does not fall back to a shared server the teammate has a deny-all assignment for", async () => {
    const { prisma } = stub(
      [
        {
          botId: "b_1",
          allowAllTools: false,
          allowedTools: [],
          server: { id: "s_shared", name: "Shared", slug: "shared" },
        },
      ],
      [{ id: "s_shared", name: "Shared", slug: "shared" }],
    );
    expect((await teammateSources(prisma, scope, ["b_1"])).has("b_1")).toBe(false);
  });

  it("omits an organization server when a personal server already uses the same slug", async () => {
    const { prisma } = stub(
      [
        { botId: "b_1", server: { name: "Mine", slug: "cal", organizationId: null } },
        {
          botId: "b_1",
          server: { name: "Org Assigned", slug: "cal", organizationId: "org_1" },
        },
      ],
      [
        { name: "Org Shared", slug: "cal", organizationId: "org_1" },
        { name: "Notes", slug: "notes", organizationId: "org_1" },
      ],
    );
    expect((await teammateSources(prisma, scope, ["b_1"])).get("b_1")).toEqual(["Mine", "Notes"]);
  });

  it("omits a shared organization server that collides with a shared personal slug", async () => {
    const { prisma } = stub(
      [],
      [
        { name: "Mine", slug: "cal", organizationId: null },
        { name: "Org Cal", slug: "cal", organizationId: "org_1" },
      ],
    );
    expect((await teammateSources(prisma, scope, ["b_1"])).get("b_1")).toEqual(["Mine"]);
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

  it("returns the roster with no sources when source lookup fails", async () => {
    const bot = {
      findMany: vi.fn(async () => [{ id: "b_1", name: "Coach", description: "Training" }]),
    };
    const teammates = await loadTeammates({ bot } as never, scope, "me", 40);
    expect(teammates).toEqual([
      { id: "b_1", name: "Coach", description: "Training", sources: undefined },
    ]);
  });
});
