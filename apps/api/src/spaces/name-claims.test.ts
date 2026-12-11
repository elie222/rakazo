import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { chooseForSpace, listOwnItems } from "./name-claims.js";

const actor: Actor = {
  userId: "user-1",
  spaceId: "space-a",
  email: "user@rakazo.test",
  isDeploymentOwner: false,
};

describe("name-claims transactions", () => {
  it("reads own items without opening a database transaction", async () => {
    const $transaction = vi.fn();
    const prisma = {
      $transaction,
      agentSkill: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "skill-1",
            name: "triage",
            spaceId: "space-a",
            userId: actor.userId,
            allSpaces: true,
            availableIn: [],
          },
        ]),
      },
      mcpServer: { findMany: vi.fn().mockResolvedValue([]) },
      capabilityInstall: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaClient;

    const items = await listOwnItems(prisma, actor);

    expect($transaction).not.toHaveBeenCalled();
    expect(items).toEqual([
      {
        kind: "skill",
        id: "skill-1",
        name: "triage",
        availability: { allSpaces: true, spaceIds: ["space-a"] },
      },
    ]);
  });

  it("uses one system RLS toggle and a 20s timeout across multiple items in chooseForSpace", async () => {
    const $queryRaw = vi.fn().mockResolvedValue([{ bypass: "off", key: "", login: "app" }]);
    const skillRows = [
      {
        id: "skill-1",
        name: "first",
        spaceId: "space-a",
        userId: actor.userId,
        allSpaces: true,
        availableIn: [],
      },
      {
        id: "skill-2",
        name: "second",
        spaceId: "space-a",
        userId: actor.userId,
        allSpaces: true,
        availableIn: [],
      },
    ];
    const tx = {
      $queryRaw,
      $executeRaw: vi.fn().mockResolvedValue(0),
      spaceMember: {
        findMany: vi.fn().mockResolvedValue([{ spaceId: "space-a" }, { spaceId: "space-b" }]),
      },
      agentSkill: {
        findMany: vi.fn(async ({ where }: { where?: { name?: unknown } }) =>
          where?.name ? [] : skillRows,
        ),
        findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) =>
          skillRows.find((row) => row.id === where.id),
        ),
        update: vi.fn().mockResolvedValue({}),
      },
      agentSkillSpace: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        createMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      mcpServer: { findMany: vi.fn().mockResolvedValue([]) },
      capabilityInstall: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const $transaction = vi.fn(
      async (fn: (client: unknown) => Promise<unknown>, _options?: unknown) => fn(tx),
    );
    const prisma = { $transaction } as unknown as PrismaClient;

    await chooseForSpace(prisma, actor, { spaceId: "space-b", items: [] });

    expect($transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 20_000 });
    expect(tx.spaceMember.findMany).toHaveBeenCalledTimes(1);
    // One runAsSystemInTransaction (read + enable + restore) plus one advisory lock per placed skill.
    const rlsQueries = $queryRaw.mock.calls.filter(
      ([strings]) => Array.isArray(strings) && strings.join("").includes("rls_bypass"),
    );
    expect(rlsQueries).toHaveLength(3);
    expect(tx.agentSkill.update).toHaveBeenCalledTimes(2);
  });
});
