import { randomUUID } from "node:crypto";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadTarget } from "./thread-target.js";
import { sendThreadMessage } from "./thread-target.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

describe.skipIf(!enabled)("person mentions (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let actor: Actor;
  let joe: { userId: string };
  let target: ThreadTarget;
  const enqueue = vi.fn().mockResolvedValue(undefined);
  const notify = vi.fn().mockResolvedValue(undefined);
  const publishChatAlert = vi.fn().mockResolvedValue(undefined);

  beforeAll(() => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
  });
  beforeEach(async () => {
    const identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, { provider: "test", address: `mention-${randomUUID()}` }),
    );
    actor = { spaceId: identity.spaceId, userId: identity.userId } as Actor;
    const space = await system.space.findUniqueOrThrow({
      where: { id: actor.spaceId },
      select: { organizationId: true },
    });
    const user = await system.user.create({
      data: { id: randomUUID(), name: "Joe", email: `joe-${randomUUID()}@example.test` },
    });
    await system.member.create({
      data: {
        id: randomUUID(),
        organizationId: space.organizationId,
        userId: user.id,
        role: "member",
        createdAt: new Date(),
      },
    });
    // Joining the organization adds Joe to its Space.
    expect(
      await system.spaceMember.count({ where: { spaceId: actor.spaceId, userId: user.id } }),
    ).toBe(1);
    joe = { userId: user.id };
    target = {
      kind: "bot",
      botId: identity.botId,
      threadId: identity.threadId,
      bot: { computer: null, name: "Scout" },
    } as ThreadTarget;
  });
  afterEach(async () => {
    publishChatAlert.mockClear();
    if (!actor || !joe) return;
    await system.messagingIdentity.deleteMany({ where: { userId: actor.userId } });
    await system.organization.deleteMany({ where: { id: actor.spaceId } });
    await system.user.deleteMany({ where: { id: { in: [actor.userId, joe.userId] } } });
  });
  afterAll(async () => {
    await close?.();
  });

  function send(input: { text: string; mentions: Array<{ kind: "person"; id: string }> }) {
    const clientNonce = randomUUID();
    const sendOnce = () =>
      runAsTenant(actor, () =>
        sendThreadMessage(
          {
            prisma,
            events: { notify, publishChatAlert } as never,
            jobs: { enqueue } as never,
            sandbox: {} as never,
          },
          actor,
          target,
          { ...input, clientNonce },
        ),
      );
    return { sendOnce };
  }

  it("saves a message for people alone without starting a run, and replays it", async () => {
    const { sendOnce } = send({
      text: "@Joe can you check this?",
      mentions: [{ kind: "person", id: joe.userId }],
    });
    const sent = await sendOnce();
    expect(sent).toEqual({ seq: expect.any(Number), runIds: [] });
    expect(await system.run.count({ where: { threadId: target.threadId } })).toBe(0);
    expect(await sendOnce()).toEqual(sent);
    await vi.waitFor(() =>
      expect(publishChatAlert).toHaveBeenCalledWith(
        joe.userId,
        expect.objectContaining({ kind: "mention", threadId: target.threadId }),
      ),
    );
  });

  it("starts the bot's run, and alerts no one, when the text does not name the person", async () => {
    const { sendOnce } = send({
      text: "can you check this?",
      mentions: [{ kind: "person", id: joe.userId }],
    });
    expect((await sendOnce()).runId).toEqual(expect.any(String));
    // Joe hears of it as an ordinary update, not as someone it names.
    await vi.waitFor(() =>
      expect(publishChatAlert).toHaveBeenCalledWith(
        joe.userId,
        expect.objectContaining({ kind: "completion" }),
      ),
    );
    expect(publishChatAlert).not.toHaveBeenCalledWith(
      joe.userId,
      expect.objectContaining({ kind: "mention" }),
    );
  });

  it("starts the bot's run when the person is outside the Space", async () => {
    const { sendOnce } = send({
      text: "@Joe can you check this?",
      mentions: [{ kind: "person", id: randomUUID() }],
    });
    expect((await sendOnce()).runId).toEqual(expect.any(String));
  });

  it("starts the bot's run when the message also names the bot", async () => {
    const { sendOnce } = send({
      text: "@Joe @Scout can you check this?",
      mentions: [{ kind: "person", id: joe.userId }],
    });
    expect((await sendOnce()).runId).toEqual(expect.any(String));
  });
});
