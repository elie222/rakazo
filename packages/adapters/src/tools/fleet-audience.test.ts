import { describe, expect, it, vi } from "vitest";
import {
  assertFleetBotAudience,
  FLEET_AUDIENCE_REFUSAL,
  fleetAudienceBotsWhere,
  fleetAudienceGroupsWhere,
} from "./fleet-audience.js";

const run = {
  spaceId: "space-1",
  userId: "user-1",
  botId: "bot-a",
  threadId: "thread-1",
};

describe("fleet audience guards", () => {
  it("locks group then bots in canonical sorted id order and throws CONFLICT on audience mismatch", async () => {
    const queries: string[] = [];
    const tx = {
      thread: { findUnique: vi.fn(async () => ({ groupId: "group-1" })) },
      chatGroupMember: {
        findMany: vi.fn(async () => [{ botId: "bot-c" }, { botId: "bot-a" }]),
      },
      $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = Array.isArray(strings) ? strings.join("?") : "";
        queries.push(`${sql.trim()} :: ${JSON.stringify(values)}`);
        if (sql.includes("chat_groups")) return [{ id: "group-1" }];
        if (sql.includes("FOR NO KEY UPDATE")) return [{ id: values[0] }];
        return [{ ok: false }];
      }),
    };

    await expect(assertFleetBotAudience(tx as never, run, ["bot-b"])).rejects.toMatchObject({
      code: "CONFLICT",
      message: FLEET_AUDIENCE_REFUSAL,
    });

    // Lock order: chat_groups first, then bots in sorted id order (bot-a, bot-b, bot-c).
    expect(queries[0]).toContain("chat_groups");
    expect(queries[1]).toContain('"bot-a"');
    expect(queries[2]).toContain('"bot-b"');
    expect(queries[3]).toContain('"bot-c"');
  });

  it("includes both viewer visibility and speaker audience filters in fleet queries", async () => {
    const prisma = {
      thread: { findUnique: vi.fn(async () => ({ groupId: null })) },
      chatGroupMember: { findMany: vi.fn(async () => []) },
      bot: {
        findUnique: vi.fn(async () => ({
          spaceId: "space-1",
          access: "selected",
          userId: "user-1",
          members: [{ userId: "user-2" }],
        })),
      },
      spaceMember: { findMany: vi.fn(async () => [{ userId: "user-owner" }]) },
    };

    const viewer = expect.objectContaining({
      OR: expect.arrayContaining([{ userId: "user-1" }]),
    });
    const audience = expect.objectContaining({
      AND: [expect.objectContaining({ access: "selected" })],
    });

    const botsWhere = await fleetAudienceBotsWhere(prisma as never, run);
    expect(botsWhere).toMatchObject({ spaceId: "space-1", archivedAt: null });
    expect(botsWhere).toEqual(viewer);
    expect(botsWhere).toEqual(audience);

    const groupsWhere = await fleetAudienceGroupsWhere(prisma as never, run);
    expect(groupsWhere).toMatchObject({ spaceId: "space-1", archivedAt: null });
    const memberBot = (groupsWhere.members as { every: { bot: unknown } }).every.bot;
    expect(memberBot).toEqual(viewer);
    expect(memberBot).toEqual(audience);
  });
});
