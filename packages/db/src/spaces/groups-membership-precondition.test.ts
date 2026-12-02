import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createGroupRepos } from "./groups.js";

const actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "test@example.test",
  isDeploymentOwner: false,
};

function fixture(activeIds: string[]) {
  const owned = ["a", "b", "c"].map((id) => ({ id, name: id, color: "gray" }));
  const record = {
    id: "group-1",
    spaceId: actor.spaceId,
    userId: actor.userId,
    name: "Team",
    pinned: false,
    sectionId: null,
    archivedAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    thread: { id: "thread-1", reads: [{ unread: false }], messages: [] },
    members: owned.map((bot) => ({ bot: { ...bot, runs: [] } })),
  };
  const lock = vi.fn().mockResolvedValue([{ id: "group-1" }]);
  const write = vi.fn().mockResolvedValue({});
  const remove = vi.fn().mockResolvedValue({ count: 2 });
  const create = vi.fn().mockResolvedValue({ count: 3 });
  const read = vi.fn(async () => {
    // The group's lock comes first; the bots it names are then held while they're checked.
    expect(lock).toHaveBeenCalled();
    return {
      thread: record.thread,
      members: activeIds.map((botId) => ({ botId, bot: { archivedAt: null } })),
    };
  });
  const tx = {
    $queryRaw: lock,
    chatGroup: {
      findFirst: read,
      update: write,
      findFirstOrThrow: vi.fn().mockResolvedValue(record),
    },
    chatGroupMember: { deleteMany: remove, createMany: create },
    message: { findMany: vi.fn(async () => []) },
    run: { findMany: vi.fn(async () => []) },
    thread: { findUnique: vi.fn(async () => ({ groupId: "group-source" })) },
    bot: { findMany: vi.fn().mockResolvedValue(owned) },
  };
  const prisma = {
    bot: { findMany: vi.fn().mockResolvedValue(owned) },
    $transaction: async (run: (client: typeof tx) => unknown) => run(tx),
  };
  return {
    repos: createGroupRepos(prisma as unknown as PrismaClient),
    lock,
    write,
    remove,
    create,
  };
}

describe("membership replacement precondition", () => {
  it("checks under the existing group lock and preserves a concurrently added member", async () => {
    const f = fixture(["a", "b", "other"]);
    await expect(
      f.repos.updateGroup(actor, {
        groupId: "group-1",
        botIds: ["a", "b", "c"],
        expectedBotIds: ["a", "b"],
      }),
    ).rejects.toThrow("Group members changed");
    expect(f.remove).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });

  it("refuses a stale roster even when its length is unchanged", async () => {
    const f = fixture(["a", "other"]);
    await expect(
      f.repos.updateGroup(actor, {
        groupId: "group-1",
        botIds: ["a", "b", "c"],
        expectedBotIds: ["a", "b"],
      }),
    ).rejects.toThrow("Group members changed");
    expect(f.remove).not.toHaveBeenCalled();
  });

  it("runs the audience guard before replacing members", async () => {
    const f = fixture(["a", "b"]);
    const guard = vi.fn(async () => undefined);
    const result = await f.repos.updateGroup(actor, {
      groupId: "group-1",
      botIds: ["a", "b", "c"],
      sourceThreadId: "thread-source",
      guard,
    });
    expect(guard).toHaveBeenCalledOnce();
    expect(f.lock.mock.invocationCallOrder[0]!).toBeLessThan(guard.mock.invocationCallOrder[0]!);
    expect(result.group.members.map((member) => member.botId)).toEqual(["a", "b", "c"]);
  });

  it("writes nothing when the audience guard refuses", async () => {
    const f = fixture(["a", "b"]);
    await expect(
      f.repos.updateGroup(actor, {
        groupId: "group-1",
        botIds: ["a", "b", "c"],
        sourceThreadId: "thread-source",
        guard: vi.fn(async () => {
          throw new Error("audience changed");
        }),
      }),
    ).rejects.toThrow("audience changed");
    expect(f.remove).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
  });

  it("locks a removed bot before checking whether its removal widens the group", async () => {
    const f = fixture(["a", "b", "other"]);
    await f.repos.updateGroup(actor, {
      groupId: "group-1",
      botIds: ["a", "b", "c"],
      expectedBotIds: ["a", "b", "other"],
    });
    const locked = f.lock.mock.calls.map((call) => JSON.stringify(call)).join("\n");
    expect(locked).toContain("other");
  });

  it("accepts an unchanged set regardless of the client's member order", async () => {
    const f = fixture(["a", "b"]);
    const result = await f.repos.updateGroup(actor, {
      groupId: "group-1",
      botIds: ["a", "b", "c"],
      expectedBotIds: ["b", "a"],
    });
    expect(result.group.members.map((member) => member.botId)).toEqual(["a", "b", "c"]);
    expect(result.cancelledRunIds).toEqual([]);
    expect(f.create).toHaveBeenCalledOnce();
  });
});
