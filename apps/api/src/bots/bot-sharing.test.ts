import { beforeEach, describe, expect, it, vi } from "vitest";

const { switchBotComputer, expireComputerControl, stopCancelledGroupRuns, wakeRun } = vi.hoisted(
  () => ({
    switchBotComputer: vi.fn(),
    expireComputerControl: vi.fn(),
    stopCancelledGroupRuns: vi.fn(),
    wakeRun: vi.fn(),
  }),
);

vi.mock("@rakazo/adapters", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rakazo/adapters")>();
  return {
    ...actual,
    switchBotComputer,
    expireComputerControl,
    stopCancelledGroupRuns,
    wakeRun,
  };
});

import {
  applyBotSharing,
  assertBotSharingChange,
  getBotSharing,
  setBotSharing,
} from "./bot-sharing.js";

function actor(userId: string) {
  return { userId, spaceId: "space-1", email: `${userId}@rakazo.test`, isDeploymentOwner: false };
}

function makeFixture(
  options: {
    bot?: {
      id?: string;
      name?: string;
      spaceId?: string;
      userId?: string;
      access?: "space" | "selected";
      computerId?: string | null;
      computerScope?: "dedicated" | "space";
      controlHolder?: string | null;
      controlUserId?: string | null;
      controlLeaseId?: string | null;
    };
    memberIds?: string[];
    owners?: string[];
    spaceMembers?: Array<{ userId: string; role: string }>;
    activeRuns?: Array<{ id: string; taskId: string; userId: string; spaceId: string }>;
  } = {},
) {
  const bot = {
    id: "bot-1",
    name: "Scout",
    spaceId: "space-1",
    userId: "user-creator",
    access: "space" as const,
    computerId: "comp-1",
    computerScope: "dedicated" as const,
    controlHolder: null as string | null,
    controlUserId: null as string | null,
    controlLeaseId: null as string | null,
    ...options.bot,
  };
  const spaceMembers = options.spaceMembers ?? [
    { userId: "user-owner", role: "owner" },
    { userId: "user-creator", role: "member" },
    { userId: "user-alice", role: "member" },
    { userId: "user-bob", role: "member" },
  ];
  const owners =
    options.owners ?? spaceMembers.filter((m) => m.role.includes("owner")).map((m) => m.userId);
  let storedMembers = [...(options.memberIds ?? [])];

  const botUpdate = vi.fn(async () => ({ id: bot.id }));
  const botMemberDeleteMany = vi.fn(
    async ({ where }: { where: { userId?: { notIn?: string[] } } }) => {
      if (where.userId?.notIn) {
        const keep = new Set(where.userId.notIn);
        storedMembers = storedMembers.filter((id) => keep.has(id));
      } else {
        storedMembers = [];
      }
      return { count: 1 };
    },
  );
  const botMemberCreateMany = vi.fn(async ({ data }: { data: Array<{ userId: string }> }) => {
    storedMembers = [...new Set([...storedMembers, ...data.map((d) => d.userId)])];
    return { count: data.length };
  });
  const routineUpdateMany = vi.fn(async () => ({ count: 1 }));
  const steeringDeleteMany = vi.fn(async () => ({ count: 1 }));
  const computerUpdate = vi.fn(async () => ({ id: bot.computerId }));
  const runUpdateMany = vi.fn(async () => ({ count: options.activeRuns?.length ?? 0 }));
  const taskUpdateMany = vi.fn(async () => ({ count: options.activeRuns?.length ?? 0 }));

  const botRow = () => ({
    id: bot.id,
    name: bot.name,
    spaceId: bot.spaceId,
    userId: bot.userId,
    access: bot.access,
    computerId: bot.computerId,
    computer: bot.computerId
      ? {
          id: bot.computerId,
          scope: bot.computerScope,
          controlHolder: bot.controlHolder,
          controlUserId: bot.controlUserId,
          controlLeaseId: bot.controlLeaseId,
        }
      : null,
  });

  const tx = {
    $queryRaw: vi.fn(async (query: unknown, ...values: unknown[]) => {
      const sql = Array.isArray(query)
        ? query.join("?")
        : typeof query === "object" && query && "strings" in query
          ? ((query as { strings: string[] }).strings ?? []).join("?")
          : "";
      const params =
        typeof query === "object" && query && "values" in query
          ? ((query as { values: unknown[] }).values ?? [])
          : values;
      if (sql.includes('"space_members"')) {
        const wanted = new Set(params.slice(1).map(String));
        return spaceMembers
          .filter((member) => wanted.has(member.userId))
          .map((member) => ({ userId: member.userId, role: member.role }));
      }
      return [{ id: bot.id }];
    }),
    bot: {
      findFirst: vi.fn(async () => botRow()),
      update: botUpdate,
    },
    botMember: {
      findMany: vi.fn(async () => storedMembers.map((userId) => ({ userId }))),
      deleteMany: botMemberDeleteMany,
      createMany: botMemberCreateMany,
    },
    spaceMember: {
      findFirst: vi.fn(
        async ({ where }: { where: { userId?: string; role?: { contains?: string } } }) => {
          const found = spaceMembers.find(
            (m) =>
              m.userId === where.userId &&
              (!where.role?.contains || m.role.includes(where.role.contains)),
          );
          return found ? { userId: found.userId } : null;
        },
      ),
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: { userId?: { in?: string[] }; role?: { contains?: string } };
        }) => {
          if (where?.role?.contains) return owners.map((userId) => ({ userId }));
          if (where?.userId?.in) {
            const wanted = new Set(where.userId.in);
            return spaceMembers
              .filter((m) => wanted.has(m.userId))
              .map((m) => ({ userId: m.userId }));
          }
          return spaceMembers.map((m) => ({ userId: m.userId }));
        },
      ),
    },
    routine: { updateMany: routineUpdateMany },
    run: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => options.activeRuns ?? []),
      findUnique: vi.fn(async () => ({ status: "cancelled" })),
      updateMany: runUpdateMany,
      updateManyAndReturn: vi.fn(async () => (options.activeRuns ?? []).map((r) => ({ id: r.id }))),
    },
    task: { updateMany: taskUpdateMany },
    computerExecutionLease: { findMany: vi.fn(async () => []) },
    computer: { update: computerUpdate },
    steeringMessage: {
      deleteMany: steeringDeleteMany,
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    approval: { updateMany: vi.fn(async () => ({ count: 0 })) },
    attempt: { updateMany: vi.fn(async () => ({ count: 0 })) },
    externalEffect: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    secret: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    message: { findMany: vi.fn(async () => []) },
    space: { findUnique: vi.fn(async () => ({ pausedAt: null })) },
    event: {
      create: vi.fn(async () => ({ seq: 4 })),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    thread: { update: vi.fn(async () => ({ nextEventSeq: 1 })) },
  };

  const prisma = {
    ...tx,
    $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
  };

  return {
    prisma: prisma as never,
    bot,
    tx,
    botUpdate,
    botMemberDeleteMany,
    botMemberCreateMany,
    routineUpdateMany,
    steeringDeleteMany,
    computerUpdate,
  };
}

describe("bot sharing service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    switchBotComputer.mockResolvedValue(undefined);
    expireComputerControl.mockResolvedValue(undefined);
    stopCancelledGroupRuns.mockResolvedValue(undefined);
    wakeRun.mockResolvedValue(undefined);
  });

  it("hides memberIds from a non-manager who can see the bot", async () => {
    const h = makeFixture({
      bot: { access: "selected" },
      memberIds: ["user-alice", "user-bob"],
    });

    const result = await getBotSharing(h.prisma, actor("user-alice"), "bot-1");
    expect(result).toEqual({
      mode: "selected",
      memberIds: [],
      memberCount: 2,
      alwaysIds: ["user-creator", "user-owner"],
      canManage: false,
    });
  });

  it("returns memberIds and canManage: true to the creator and Space owner", async () => {
    const h = makeFixture({
      bot: { access: "selected" },
      memberIds: ["user-alice"],
    });

    await expect(getBotSharing(h.prisma, actor("user-creator"), "bot-1")).resolves.toMatchObject({
      canManage: true,
      memberIds: ["user-alice"],
      memberCount: 1,
    });
    await expect(getBotSharing(h.prisma, actor("user-owner"), "bot-1")).resolves.toMatchObject({
      canManage: true,
      memberIds: ["user-alice"],
      memberCount: 1,
    });
  });

  it("forbids sharing changes by a member who is neither the creator nor an owner", async () => {
    const h = makeFixture();
    await expect(
      setBotSharing(h.prisma, actor("user-alice"), {
        botId: "bot-1",
        mode: "selected",
        memberIds: ["user-alice"],
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(h.botUpdate).not.toHaveBeenCalled();
  });

  it("refuses restricting a bot on a Team Computer directly, and moves it automatically via applyBotSharing", async () => {
    const h = makeFixture({ bot: { computerScope: "space" } });

    await expect(
      setBotSharing(h.prisma, actor("user-creator"), {
        botId: "bot-1",
        mode: "selected",
        memberIds: ["user-alice"],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      assertBotSharingChange(h.prisma, actor("user-creator"), {
        botId: "bot-1",
        mode: "selected",
        memberIds: ["user-alice"],
      }),
    ).resolves.toEqual({ needsDedicatedComputer: true });

    switchBotComputer.mockImplementationOnce(async () => {
      h.bot.computerScope = "dedicated";
    });
    const events = {
      notify: vi.fn(async () => undefined),
      draftRecordingsOfLease: vi.fn(async () => []),
      publishSpaceChange: vi.fn(async () => undefined),
    };
    const deps = {
      prisma: h.prisma,
      home: {},
      sandbox: {},
      jobs: { cancel: vi.fn(async () => undefined) },
      events,
      repos: { getBot: vi.fn(), setBotComputer: vi.fn() },
    };

    const updated = await applyBotSharing(deps as never, actor("user-creator"), {
      botId: "bot-1",
      mode: "selected",
      memberIds: ["user-alice"],
    });
    expect(switchBotComputer).toHaveBeenCalledWith(
      deps,
      actor("user-creator"),
      "bot-1",
      "dedicated",
    );
    expect(updated.mode).toBe("selected");
    expect(updated.memberIds).toEqual(["user-alice"]);
    expect(events.publishSpaceChange).toHaveBeenCalledWith("space-1", "routines");
  });

  it("rejects chosen members who are not in the Space", async () => {
    const h = makeFixture();
    await expect(
      setBotSharing(h.prisma, actor("user-creator"), {
        botId: "bot-1",
        mode: "selected",
        memberIds: ["user-stranger"],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(h.botUpdate).not.toHaveBeenCalled();
  });

  it("deletes bot_members and bumps screenGeneration when widening back to space", async () => {
    const h = makeFixture({
      bot: { access: "selected" },
      memberIds: ["user-alice"],
    });

    const result = await setBotSharing(h.prisma, actor("user-owner"), {
      botId: "bot-1",
      mode: "space",
      memberIds: ["user-alice"],
    });
    expect(h.botUpdate).toHaveBeenCalledWith({
      where: { id: "bot-1" },
      data: { access: "space", screenGeneration: { increment: 1 } },
    });
    expect(h.botMemberDeleteMany).toHaveBeenCalledWith({ where: { botId: "bot-1" } });
    expect(h.botMemberCreateMany).not.toHaveBeenCalled();
    expect(result.sharing.mode).toBe("space");
    expect(result.sharing.memberIds).toEqual([]);
  });

  it("pauses routines, deletes steering, and releases held computer control for removed members", async () => {
    const h = makeFixture({
      bot: {
        access: "selected",
        controlHolder: "user",
        controlUserId: "user-bob",
        controlLeaseId: "lease-bob",
      },
      memberIds: ["user-alice", "user-bob"],
    });

    const result = await setBotSharing(h.prisma, actor("user-creator"), {
      botId: "bot-1",
      mode: "selected",
      memberIds: ["user-alice"],
    });

    expect(h.routineUpdateMany).toHaveBeenCalledWith({
      where: {
        userId: { notIn: ["user-creator", "user-alice", "user-owner"] },
        OR: [{ botId: "bot-1" }, { thread: { group: { members: { some: { botId: "bot-1" } } } } }],
      },
      data: { active: false, nextRunAt: null, resumeOnRestore: false },
    });
    expect(h.steeringDeleteMany).toHaveBeenCalledWith({
      where: {
        userId: { notIn: ["user-creator", "user-alice", "user-owner"] },
        OR: [
          { botId: "bot-1" },
          { message: { thread: { group: { members: { some: { botId: "bot-1" } } } } } },
        ],
      },
    });
    expect(result.heldControls).toEqual([{ computerId: "comp-1", leaseId: "lease-bob" }]);
  });

  it("emits run.cancelled and clears thread.progress for cancelled removed-member runs", async () => {
    const h = makeFixture({
      bot: { access: "space" },
      activeRuns: [
        {
          id: "run-bob",
          taskId: "task-bob",
          userId: "user-bob",
          spaceId: "space-1",
          threadId: "thread-1",
          botId: "bot-1",
        } as never,
      ],
    });
    h.tx.run.updateMany.mockResolvedValueOnce({ count: 1 });
    (h.tx.run as { findMany: ReturnType<typeof vi.fn> }).findMany
      .mockResolvedValueOnce([
        {
          id: "run-bob",
          taskId: "task-bob",
          userId: "user-bob",
          spaceId: "space-1",
          threadId: "thread-1",
          botId: "bot-1",
        },
      ])
      .mockResolvedValueOnce([]);
    (h.tx.thread as { update: ReturnType<typeof vi.fn> }).update.mockResolvedValue({
      nextEventSeq: 4,
    });

    const result = await setBotSharing(h.prisma, actor("user-creator"), {
      botId: "bot-1",
      mode: "selected",
      memberIds: ["user-alice"],
    });

    expect(result.cancelledRunIds).toEqual(["run-bob"]);
    expect(result.events).toEqual([{ threadId: "thread-1", seq: 4 }]);
    expect(h.tx.event.deleteMany).toHaveBeenCalledWith({
      where: { type: "thread.progress", runId: { in: ["run-bob"] } },
    });
    expect(h.tx.event.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ type: "run.cancelled", runId: "run-bob" }),
      }),
    );
  });
});
