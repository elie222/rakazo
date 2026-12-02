import { readPublicTask } from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createGroupRepos,
  createRepos,
  IsolationError,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getSpaceArtifactById, listSpaceArtifacts } from "../content/artifacts.js";
import { listRoutineRuns } from "../routines/routine-runs.js";
import { getBotSharing, setBotSharing } from "./bot-sharing.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

type Identity = { userId: string; spaceId: string };

describePostgres("bot sharing (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `bot-sharing-organization-${suffix}`;
  const spaceId = `bot-sharing-space-${suffix}`;
  const owner: Identity = { userId: `bot-sharing-owner-${suffix}`, spaceId };
  const creator: Identity = { userId: `bot-sharing-creator-${suffix}`, spaceId };
  const chosen: Identity = { userId: `bot-sharing-chosen-${suffix}`, spaceId };
  const other: Identity = { userId: `bot-sharing-other-${suffix}`, spaceId };
  const people = [owner, creator, chosen, other];
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let botId = "";
  const artifactId = `bot-sharing-artifact-${suffix}`;
  let otherRoutineId = "";
  let otherTaskId = "";
  let threadId = "";
  let peerId = "";

  const actorFor = (person: Identity) => ({
    userId: person.userId,
    spaceId: person.spaceId,
    email: `${person.userId}@rakazo.test`,
    isDeploymentOwner: false,
  });

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    const createdAt = new Date();
    const system = asSystem(prisma);
    await system.organization.create({
      data: { id: organizationId, name: "Bot sharing", slug: organizationId, createdAt },
    });
    for (const person of people) {
      await system.user.create({
        data: {
          id: person.userId,
          name: person.userId,
          email: `${person.userId}@rakazo.test`,
          emailVerified: false,
        },
      });
      await system.member.create({
        data: {
          id: `${person.userId}-member`,
          organizationId,
          userId: person.userId,
          role: person === owner ? "owner" : "member",
          createdAt,
        },
      });
    }
    await system.space.create({
      data: { id: spaceId, organizationId, name: "Bot sharing", createdByUserId: owner.userId },
    });
    for (const person of people) {
      await system.spaceMember.create({
        data: {
          id: `${person.userId}-space-member`,
          spaceId,
          organizationId,
          userId: person.userId,
          role: person === owner ? "owner" : "member",
          createdAt,
        },
      });
    }
    const bot = await runAsTenant(creator, () =>
      createRepos(prisma).createBot(actorFor(creator), {
        name: "Team helper",
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    botId = bot.id;
    threadId = bot.threadId;
    const otherTask = await system.task.create({
      data: {
        spaceId,
        botId,
        threadId,
        userId: other.userId,
        prompt: "Read the private bot",
        status: "completed",
      },
    });
    otherTaskId = otherTask.id;
    const peer = await runAsTenant(creator, () =>
      createRepos(prisma).createBot(actorFor(creator), {
        name: "Peer helper",
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    peerId = peer.id;
    const otherRoutine = await system.routine.create({
      data: {
        spaceId,
        botId,
        userId: other.userId,
        name: "Other's schedule",
        prompt: "Say hello",
        crons: ["0 9 * * *"],
        active: true,
      },
    });
    otherRoutineId = otherRoutine.id;
    await system.routine.create({
      data: {
        spaceId,
        botId,
        userId: chosen.userId,
        name: "Chosen's schedule",
        prompt: "Say hello",
        crons: ["0 9 * * *"],
        active: true,
      },
    });
    await system.artifact.create({
      data: {
        id: artifactId,
        spaceId,
        botId,
        userId: creator.userId,
        name: "private.txt",
        mimeType: "text/plain",
        size: 6,
        hash: "artifact-hash",
        storageKey: "artifact-key",
      },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await asSystem(prisma).organization.deleteMany({ where: { id: organizationId } });
    await asSystem(prisma).user.deleteMany({ where: { id: { in: people.map((p) => p.userId) } } });
    await close?.();
  });

  it("starts shared with the whole Space", async () => {
    const sharing = await runAsTenant(creator, () =>
      getBotSharing(prisma, actorFor(creator), botId),
    );
    expect(sharing).toMatchObject({
      mode: "space",
      memberIds: [],
      memberCount: 0,
      canManage: true,
    });
    expect(sharing.alwaysIds).toEqual(expect.arrayContaining([creator.userId, owner.userId]));
    const asChosen = await runAsTenant(chosen, () =>
      getBotSharing(prisma, actorFor(chosen), botId),
    );
    expect(asChosen.canManage).toBe(false);
    expect(asChosen.memberIds).toEqual([]);
  });

  it("lets its creator share it with chosen people only", async () => {
    const sharing = await runAsTenant(creator, () =>
      setBotSharing(prisma, actorFor(creator), {
        botId,
        mode: "selected",
        memberIds: [chosen.userId],
      }),
    );
    expect(sharing).toMatchObject({
      mode: "selected",
      memberIds: [chosen.userId],
      memberCount: 1,
      canManage: true,
    });
    const bots = await runAsTenant(other, () => createRepos(prisma).listBots(actorFor(other)));
    expect(bots.map((bot) => bot.id)).not.toContain(botId);
    const routines = await asSystem(prisma).routine.findMany({
      where: { botId },
      select: { userId: true, active: true },
    });
    expect(routines.find((routine) => routine.userId === other.userId)?.active).toBe(false);
    expect(routines.find((routine) => routine.userId === chosen.userId)?.active).toBe(true);
  });

  it("does not let a person read a routine of a bot they cannot see", async () => {
    await expect(
      runAsTenant(other, () => listRoutineRuns(prisma, actorFor(other), otherRoutineId)),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      runAsTenant(chosen, () => listRoutineRuns(prisma, actorFor(chosen), otherRoutineId)),
    ).resolves.toMatchObject({ runs: [] });
  });

  it("stops returning a task once its runner is outside the audience", async () => {
    await expect(
      runAsTenant(other, () =>
        readPublicTask(prisma, { taskId: otherTaskId, userId: other.userId, spaceId }),
      ),
    ).resolves.toBeNull();
    await expect(
      runAsTenant(chosen, () =>
        readPublicTask(prisma, { taskId: otherTaskId, userId: other.userId, spaceId }),
      ),
    ).resolves.toBeNull();
  });

  it("hides a restricted bot's files from people not named on it", async () => {
    const asOther = await runAsTenant(other, () =>
      listSpaceArtifacts({ prisma }, actorFor(other), {}),
    );
    expect(asOther.items.map((item) => item.id)).not.toContain(artifactId);
    const asChosen = await runAsTenant(chosen, () =>
      listSpaceArtifacts({ prisma }, actorFor(chosen), {}),
    );
    expect(asChosen.items.map((item) => item.id)).toContain(artifactId);
    const files = { get: async () => Buffer.from("file") };
    await expect(
      runAsTenant(other, () =>
        getSpaceArtifactById({ prisma, artifacts: files as never }, actorFor(other), {
          artifactId,
        }),
      ),
    ).rejects.toBeInstanceOf(IsolationError);
    await expect(
      runAsTenant(chosen, () =>
        getSpaceArtifactById({ prisma, artifacts: files as never }, actorFor(chosen), {
          artifactId,
        }),
      ),
    ).resolves.toMatchObject({ id: artifactId });
  });

  it("does not let a listed person change the list", async () => {
    await expect(
      runAsTenant(chosen, () =>
        setBotSharing(prisma, actorFor(chosen), {
          botId,
          mode: "space",
          memberIds: [],
        }),
      ),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
  });

  it("refuses people who are not in the Space", async () => {
    await expect(
      runAsTenant(creator, () =>
        setBotSharing(prisma, actorFor(creator), {
          botId,
          mode: "selected",
          memberIds: ["not-a-member"],
        }),
      ),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
  });

  it("lets the same manager widen bots that exchanged private work", async () => {
    const source = await runAsTenant(creator, () =>
      createRepos(prisma).createBot(actorFor(creator), {
        name: "Private source",
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    const receiver = await runAsTenant(creator, () =>
      createRepos(prisma).createBot(actorFor(creator), {
        name: "Private receiver",
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    for (const id of [source.id, receiver.id]) {
      await setBotSharing(prisma, actorFor(creator), {
        botId: id,
        mode: "selected",
        memberIds: [chosen.userId],
      });
    }
    for (const [threadId, from, suffixPart] of [
      [receiver.threadId, source, "received"],
      [source.threadId, receiver, "sent"],
    ] as const) {
      await asSystem(prisma).message.create({
        data: {
          id: `bot-sharing-${suffixPart}-${suffix}`,
          threadId,
          seq: 1,
          role: "user",
          blocks: [
            {
              kind: "bot_message_received",
              fromBotId: from.id,
              fromBotName: from.name,
              text: "Only for chosen people",
              hop: 1,
            },
          ],
          createdAt: new Date(),
        },
      });
    }
    const widened = await runAsTenant(creator, () =>
      setBotSharing(prisma, actorFor(creator), {
        botId: receiver.id,
        mode: "space",
        memberIds: [],
      }),
    );
    expect(widened.mode).toBe("space");
  });

  it("refuses to widen a bot carrying another creator's private work", async () => {
    const source = await runAsTenant(other, () =>
      createRepos(prisma).createBot(actorFor(other), {
        name: "Other's source",
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    const receiver = await runAsTenant(creator, () =>
      createRepos(prisma).createBot(actorFor(creator), {
        name: "Creator's receiver",
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    for (const [person, id] of [
      [other, source.id],
      [creator, receiver.id],
    ] as const) {
      await setBotSharing(prisma, actorFor(person), {
        botId: id,
        mode: "selected",
        memberIds: [chosen.userId],
      });
    }
    await asSystem(prisma).message.create({
      data: {
        id: `bot-sharing-other-received-${suffix}`,
        threadId: receiver.threadId,
        seq: 1,
        role: "user",
        blocks: [
          {
            kind: "bot_message_received",
            fromBotId: source.id,
            fromBotName: source.name,
            text: "Only for chosen people",
            hop: 1,
          },
        ],
        createdAt: new Date(),
      },
    });
    await expect(
      runAsTenant(creator, () =>
        setBotSharing(prisma, actorFor(creator), {
          botId: receiver.id,
          mode: "space",
          memberIds: [],
        }),
      ),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
  });

  it("refuses to widen a copy past the bot it copied", async () => {
    const source = await runAsTenant(creator, () =>
      createRepos(prisma).createBot(actorFor(creator), {
        name: "Copied instructions",
        description: "",
        instructions: "Keep the source's private playbook.",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    await setBotSharing(prisma, actorFor(creator), {
      botId: source.id,
      mode: "selected",
      memberIds: [chosen.userId],
    });
    const copy = await runAsTenant(chosen, () =>
      createRepos(prisma).createBot(actorFor(chosen), {
        name: "Copy of the playbook",
        description: "",
        instructions: source.instructions,
        notifyOnFinish: true,
        computerMode: "dedicated",
        inheritSharingFrom: source.id,
      }),
    );
    await expect(
      runAsTenant(chosen, () =>
        setBotSharing(prisma, actorFor(chosen), {
          botId: copy.id,
          mode: "space",
          memberIds: [],
        }),
      ),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
  });

  it("refuses to widen a spawned bot past the parent prompt's creator", async () => {
    const parent = await runAsTenant(other, () =>
      createRepos(prisma).createBot(actorFor(other), {
        name: "Prompt writer",
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    const child = await runAsTenant(creator, () =>
      createRepos(prisma).createBot(actorFor(creator), {
        name: "Spawned reader",
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    for (const [person, id] of [
      [other, parent.id],
      [creator, child.id],
    ] as const) {
      await setBotSharing(prisma, actorFor(person), {
        botId: id,
        mode: "selected",
        memberIds: [chosen.userId],
      });
    }
    const task = await asSystem(prisma).task.create({
      data: {
        spaceId,
        botId: parent.id,
        threadId: parent.threadId,
        userId: other.userId,
        prompt: "Spawn the child",
        status: "completed",
      },
    });
    const spawnRun = await asSystem(prisma).run.create({
      data: {
        spaceId,
        botId: parent.id,
        threadId: child.threadId,
        taskId: task.id,
        userId: other.userId,
        status: "completed",
        trigger: "user",
      },
    });
    await asSystem(prisma).message.create({
      data: {
        id: `bot-sharing-spawn-prompt-${suffix}`,
        threadId: child.threadId,
        seq: 1,
        role: "user",
        runId: spawnRun.id,
        blocks: [{ kind: "text", text: "The parent's private prompt" }],
        createdAt: new Date(),
      },
    });
    await expect(
      runAsTenant(creator, () =>
        setBotSharing(prisma, actorFor(creator), {
          botId: child.id,
          mode: "space",
          memberIds: [],
        }),
      ),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
  });

  it("refuses to widen a bot that read another chat", async () => {
    const reader = await runAsTenant(creator, () =>
      createRepos(prisma).createBot(actorFor(creator), {
        name: "History reader",
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    await setBotSharing(prisma, actorFor(creator), {
      botId: reader.id,
      mode: "selected",
      memberIds: [chosen.userId],
    });
    await asSystem(prisma).message.create({
      data: {
        id: `bot-sharing-history-read-${suffix}`,
        threadId: reader.threadId,
        seq: 1,
        role: "bot",
        blocks: [{ kind: "text", text: "I read the other chat." }],
        toolHistory: JSON.stringify({
          steps: [
            {
              tool: "search_history",
              calls: [{ arguments: JSON.stringify({ scope: "my_chats", query: "private" }) }],
            },
          ],
        }),
        createdAt: new Date(),
      },
    });
    await expect(
      runAsTenant(creator, () =>
        setBotSharing(prisma, actorFor(creator), {
          botId: reader.id,
          mode: "space",
          memberIds: [],
        }),
      ),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
  });

  it.each([
    ["list_fleet", { bot_id: "another-bot" }],
    ["schedule_list", { bot_name: "Another bot" }],
  ])("refuses to widen a bot that read another bot with %s", async (tool, args) => {
    const reader = await runAsTenant(creator, () =>
      createRepos(prisma).createBot(actorFor(creator), {
        name: `Fleet reader ${tool}`,
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    await setBotSharing(prisma, actorFor(creator), {
      botId: reader.id,
      mode: "selected",
      memberIds: [chosen.userId],
    });
    await asSystem(prisma).message.create({
      data: {
        id: `bot-sharing-${tool}-${suffix}`,
        threadId: reader.threadId,
        seq: 1,
        role: "bot",
        blocks: [
          {
            kind: "steps",
            steps: [{ label: "Read another bot", count: 1, outcomes: { succeeded: 1 } }],
          },
        ],
        toolHistory: JSON.stringify({
          steps: [{ tool, calls: [{ arguments: JSON.stringify(args) }] }],
        }),
        createdAt: new Date(),
      },
    });
    await expect(
      runAsTenant(creator, () =>
        setBotSharing(prisma, actorFor(creator), {
          botId: reader.id,
          mode: "space",
          memberIds: [],
        }),
      ),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
  });

  it("lets a bot widen after reading its own chat", async () => {
    const reader = await runAsTenant(creator, () =>
      createRepos(prisma).createBot(actorFor(creator), {
        name: "Own history reader",
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    await setBotSharing(prisma, actorFor(creator), {
      botId: reader.id,
      mode: "selected",
      memberIds: [chosen.userId],
    });
    await asSystem(prisma).message.create({
      data: {
        id: `bot-sharing-own-history-${suffix}`,
        threadId: reader.threadId,
        seq: 1,
        role: "bot",
        blocks: [{ kind: "text", text: "I read my own chat." }],
        toolHistory: JSON.stringify({
          steps: [
            {
              tool: "read_history",
              calls: [{ arguments: JSON.stringify({ threadId: reader.threadId }) }],
            },
          ],
        }),
        createdAt: new Date(),
      },
    });
    await expect(
      runAsTenant(creator, () =>
        setBotSharing(prisma, actorFor(creator), {
          botId: reader.id,
          mode: "space",
          memberIds: [],
        }),
      ),
    ).resolves.toMatchObject({ mode: "space" });
  });

  it("refuses to widen a bot whose ticket work outlived its author", async () => {
    const reader = await runAsTenant(creator, () =>
      createRepos(prisma).createBot(actorFor(creator), {
        name: "Ticket reader",
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    const author = await runAsTenant(creator, () =>
      createRepos(prisma).createBot(actorFor(creator), {
        name: "Deleted ticket author",
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    await setBotSharing(prisma, actorFor(creator), {
      botId: reader.id,
      mode: "selected",
      memberIds: [chosen.userId],
    });
    const system = asSystem(prisma);
    const board = await system.board.create({
      data: {
        id: `bot-sharing-board-${suffix}-${reader.id}`,
        spaceId,
        nextNumber: 2,
      },
    });
    const ticket = await system.ticket.create({
      data: {
        boardId: board.id,
        spaceId,
        number: 1,
        title: "Work for the reader",
        assigneeBotId: reader.id,
        createdByBotId: author.id,
        createdByBotIdSnapshot: author.id,
      },
    });
    await system.ticketComment.create({
      data: {
        ticketId: ticket.id,
        spaceId,
        authorBotId: author.id,
        authorBotIdSnapshot: author.id,
        body: "Private note",
      },
    });
    await system.bot.delete({ where: { id: author.id } });
    await expect(
      runAsTenant(creator, () =>
        setBotSharing(prisma, actorFor(creator), {
          botId: reader.id,
          mode: "space",
          memberIds: [],
        }),
      ),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
  });

  it("refuses to widen a bot that updated another bot's ticket", async () => {
    const editor = await runAsTenant(creator, () =>
      createRepos(prisma).createBot(actorFor(creator), {
        name: "Ticket editor",
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    await setBotSharing(prisma, actorFor(creator), {
      botId: editor.id,
      mode: "selected",
      memberIds: [chosen.userId],
    });
    await asSystem(prisma).message.create({
      data: {
        id: `bot-sharing-ticket-update-${suffix}`,
        threadId: editor.threadId,
        seq: 1,
        role: "bot",
        blocks: [{ kind: "text", text: "I updated the ticket." }],
        toolHistory: JSON.stringify({
          steps: [
            {
              tool: "ticket_update",
              calls: [{ arguments: JSON.stringify({ id: "another-bot-ticket" }) }],
            },
          ],
        }),
        createdAt: new Date(),
      },
    });
    await expect(
      runAsTenant(creator, () =>
        setBotSharing(prisma, actorFor(creator), {
          botId: editor.id,
          mode: "space",
          memberIds: [],
        }),
      ),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
  });

  it("refuses to widen a bot whose tool calls were not kept", async () => {
    const reader = await runAsTenant(creator, () =>
      createRepos(prisma).createBot(actorFor(creator), {
        name: "Unkept reader",
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    await setBotSharing(prisma, actorFor(creator), {
      botId: reader.id,
      mode: "selected",
      memberIds: [chosen.userId],
    });
    await asSystem(prisma).message.create({
      data: {
        id: `bot-sharing-unkept-${suffix}`,
        threadId: reader.threadId,
        seq: 1,
        role: "bot",
        blocks: [
          {
            kind: "steps",
            steps: [{ label: "Read history", count: 1, outcomes: { succeeded: 1 } }],
          },
        ],
        createdAt: new Date(),
      },
    });
    await expect(
      runAsTenant(creator, () =>
        setBotSharing(prisma, actorFor(creator), {
          botId: reader.id,
          mode: "space",
          memberIds: [],
        }),
      ),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
  });

  it("cancels a removed person's queued run on a selected bot", async () => {
    const runner = await runAsTenant(creator, () =>
      createRepos(prisma).createBot(actorFor(creator), {
        name: "Queued runner",
        description: "",
        instructions: "",
        notifyOnFinish: true,
        computerMode: "dedicated",
      }),
    );
    await setBotSharing(prisma, actorFor(creator), {
      botId: runner.id,
      mode: "selected",
      memberIds: [chosen.userId],
    });
    const system = asSystem(prisma);
    const task = await system.task.create({
      data: {
        spaceId,
        botId: runner.id,
        threadId: runner.threadId,
        userId: chosen.userId,
        prompt: "Read the private bot",
        status: "queued",
      },
    });
    const run = await system.run.create({
      data: {
        spaceId,
        botId: runner.id,
        threadId: runner.threadId,
        taskId: task.id,
        userId: chosen.userId,
        status: "queued",
        trigger: "user",
      },
    });

    await setBotSharing(prisma, actorFor(creator), {
      botId: runner.id,
      mode: "selected",
      memberIds: [],
    });

    await expect(system.run.findUnique({ where: { id: run.id } })).resolves.toMatchObject({
      status: "cancelled",
    });
  });

  it("shows a group holding a selected bot only to people who see all of its bots", async () => {
    const groupId = `bot-sharing-group-${suffix}`;
    await asSystem(prisma).chatGroup.create({
      data: { id: groupId, spaceId, userId: creator.userId, name: "Team" },
    });
    await asSystem(prisma).chatGroupMember.createMany({
      data: [
        { groupId, botId },
        { groupId, botId: peerId },
      ],
    });
    await asSystem(prisma).thread.create({
      data: { id: `${groupId}-thread`, spaceId, userId: creator.userId, groupId },
    });
    const listedFor = async (person: Identity) =>
      (
        await runAsTenant(person, () =>
          createGroupRepos(prisma).listGroups(actorFor(person), { archived: false }),
        )
      ).map((group) => group.id);
    expect(await listedFor(chosen)).toContain(groupId);
    expect(await listedFor(other)).not.toContain(groupId);
    await expect(
      runAsTenant(other, () => createGroupRepos(prisma).getGroup(actorFor(other), groupId)),
    ).rejects.toBeInstanceOf(IsolationError);
  });
});
