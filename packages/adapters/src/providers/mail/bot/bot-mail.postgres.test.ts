import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  bootstrapUserSpace,
  botEmailApprovalRecipients,
  createDb,
  reserveBotEmailSend,
  runAsTenant,
  updateBotRecipients,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { proactiveScope } from "../../../proactive/state.js";
import { BotMailProvider, resolveInboundThread, sendBotEmailCore } from "./index.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;
const DOMAIN = "bots.test";

describePostgres("BotMailProvider & mail schema (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const users: string[] = [];
  const names: string[] = [];
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let system: PrismaClient;
  let sequence = 0;

  async function signup(label: string) {
    const userId = `bot-mail-${++sequence}-${label}-${suffix}`;
    users.push(userId);
    await system.user.create({
      data: { id: userId, name: label, email: `${userId}@example.test`, emailVerified: true },
    });
    const { spaceId } = await bootstrapUserSpace(system, { id: userId });
    return { userId, spaceId };
  }

  async function createBotWithEmail(owner: { userId: string; spaceId: string }, label: string) {
    const bot = await system.bot.create({
      data: { spaceId: owner.spaceId, userId: owner.userId, name: label, color: "blue" },
    });
    const emailName = `${label.toLowerCase()}-${++sequence}-${suffix}`.slice(0, 48);
    names.push(emailName);
    await system.botEmailAddress.create({ data: { name: emailName, botId: bot.id } });
    return { bot, address: `${emailName}@${DOMAIN}` };
  }

  beforeAll(() => {
    db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
  });

  afterAll(async () => {
    if (!db) return;
    await system.botEmailAddress.deleteMany({ where: { name: { in: names } } });
    await system.organization.deleteMany({
      where: { members: { some: { userId: { in: users } } } },
    });
    await system.user.deleteMany({ where: { id: { in: users } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("keeps approvals specific to the send or mailbox, including CC and revocation", async () => {
    const owner = await signup("Sender");
    const { bot } = await createBotWithEmail(owner, "First");
    const second = await createBotWithEmail(owner, "Second");
    const scope = { ...owner, botId: bot.id };
    const to = "first@example.test",
      cc = "copy@example.test";
    const send = { ...scope, recipients: [to, cc] };
    const change = (allow: boolean) =>
      runAsTenant(owner, () =>
        prisma.$transaction((tx) => updateBotRecipients(tx, scope, [to], allow)),
      );
    await change(true);
    expect(await botEmailApprovalRecipients(prisma, send)).toEqual([cc]);
    expect(await reserveBotEmailSend(prisma, { ...send, approvedRecipients: [cc] })).toHaveProperty(
      "id",
    );
    expect(await reserveBotEmailSend(prisma, send)).toEqual({
      blocked: [cc],
      ownerApprovals: true,
    });
    expect(await reserveBotEmailSend(prisma, { ...send, botId: second.bot.id })).toEqual({
      blocked: [to, cc],
      ownerApprovals: true,
    });
    await change(false);
    expect(await reserveBotEmailSend(prisma, send)).toEqual({
      blocked: [to, cc],
      ownerApprovals: true,
    });
    await system.user.update({
      where: { id: owner.userId },
      data: { botEmailOwnerApprovals: false },
    });
    await expect(change(true)).rejects.toThrow("disabled");
    expect(await reserveBotEmailSend(prisma, send)).toEqual({
      blocked: [to, cc],
      ownerApprovals: false,
    });
  });
  it("has the partial active-inbox index on bot_email_messages", async () => {
    const indexes = await system.$queryRaw<Array<{ indexname: string; indexdef: string }>>`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE tablename = 'bot_email_messages'
        AND indexname = 'bot_email_messages_botId_receivedAt_active_idx'
    `;
    expect(indexes).toHaveLength(1);
    expect(indexes[0]?.indexdef).toContain('WHERE ("archivedAt" IS NULL)');
  });

  it("enforces RLS on email_labels and bot_email_message_labels across Spaces", async () => {
    const ownerA = await signup("rls-a");
    const ownerB = await signup("rls-b");
    const { bot: botA } = await createBotWithEmail(ownerA, "BotA");

    const provider = new BotMailProvider({ prisma, inboundEmailDomain: DOMAIN });

    const label = await runAsTenant(ownerA, () =>
      provider.createLabel(ownerA, { mailboxId: botA.id, name: "VIP" }),
    );
    const msg = await system.botEmailMessage.create({
      data: {
        spaceId: ownerA.spaceId,
        botId: botA.id,
        key: `k-rls-${suffix}`,
        fromAddress: "sender@example.test",
        fromName: "Sender",
        verified: true,
        to: ["bota@bots.test"],
        cc: [],
        subject: "Secret",
        text: "Hello",
      },
    });
    await runAsTenant(ownerA, () =>
      provider.setThreadLabels(ownerA, {
        mailboxId: botA.id,
        threadId: msg.id,
        labelIds: [label.id],
      }),
    );

    // Space B cannot see Space A's labels or message-label links under RLS.
    const labelsVisibleToB = await runAsTenant(ownerB, () => prisma.emailLabel.findMany());
    const linksVisibleToB = await runAsTenant(ownerB, () => prisma.botEmailMessageLabel.findMany());
    expect(labelsVisibleToB).toEqual([]);
    expect(linksVisibleToB).toEqual([]);
  });

  it("enforces owner-only authorization within a shared Space", async () => {
    const owner = await signup("shared-owner");
    const peer = await signup("shared-peer");
    const space = await system.space.findUniqueOrThrow({
      where: { id: owner.spaceId },
      select: { organizationId: true },
    });
    // Joining the organization also adds the peer to its default Space (the owner's) as a member.
    await system.member.create({
      data: {
        id: `m-peer-${suffix}`,
        organizationId: space.organizationId,
        userId: peer.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    const peerMembership = await system.spaceMember.findUniqueOrThrow({
      where: { spaceId_userId: { spaceId: owner.spaceId, userId: peer.userId } },
      select: { role: true },
    });
    expect(peerMembership.role).toBe("member");
    const { bot } = await createBotWithEmail(owner, "PrivateBot");
    const provider = new BotMailProvider({ prisma, inboundEmailDomain: DOMAIN });

    const peerActor = { spaceId: owner.spaceId, userId: peer.userId };
    const peerMailboxes = await runAsTenant(peerActor, () => provider.listMailboxes(peerActor));
    expect(peerMailboxes).toEqual([]);

    await expect(
      runAsTenant(peerActor, () => provider.listLabels(peerActor, bot.id)),
    ).rejects.toThrow(/Mailbox not found/);
  });

  it("threads inbound replies by References/Message-ID and merges out-of-order arrivals", async () => {
    const owner = await signup("threading");
    const { bot } = await createBotWithEmail(owner, "ThreadBot");

    // Message 1 arrives first with its own messageId.
    const m1 = await system.botEmailMessage.create({
      data: {
        spaceId: owner.spaceId,
        botId: bot.id,
        key: `k1-${suffix}`,
        messageId: `<m1-${suffix}@ext.test>`,
        references: [],
        fromAddress: "alice@ext.test",
        fromName: "Alice",
        verified: true,
        to: ["threadbot@bots.test"],
        cc: [],
        subject: "Project",
        text: "First",
        receivedAt: new Date("2026-01-01T10:00:00Z"),
      },
    });
    // Note m1.threadId is null — fallback is m1.id.
    const resolved2 = await resolveInboundThread(system, {
      botId: bot.id,
      messageId: `<m2-${suffix}@ext.test>`,
      references: [`<m1-${suffix}@ext.test>`],
    });
    expect(resolved2).toBe(m1.id);

    // Separate existing thread: untrusted References listing both threads picks the most recent
    // match without merging the two existing threads together.
    const m3 = await system.botEmailMessage.create({
      data: {
        spaceId: owner.spaceId,
        botId: bot.id,
        key: `k3-${suffix}`,
        messageId: `<m3-${suffix}@ext.test>`,
        references: [],
        fromAddress: "alice@ext.test",
        fromName: "Alice",
        verified: true,
        to: ["threadbot@bots.test"],
        cc: [],
        subject: "Unrelated",
        text: "Separate thread",
        receivedAt: new Date("2026-01-01T10:10:00Z"),
      },
    });

    const resolvedBest = await resolveInboundThread(system, {
      botId: bot.id,
      messageId: `<m4-${suffix}@ext.test>`,
      references: [`<m1-${suffix}@ext.test>`, `<m3-${suffix}@ext.test>`],
    });
    expect(resolvedBest).toBe(m3.id);

    const unchangedM1 = await system.botEmailMessage.findUniqueOrThrow({ where: { id: m1.id } });
    expect(unchangedM1.threadId).toBeNull();
  });

  it("keeps an uncertain reply suppressed even after the outbound row is removed", async () => {
    const owner = await signup("reply");
    const { bot, address } = await createBotWithEmail(owner, "ReplyBot");
    const threadId = `reply-${suffix}`;
    const sender = "sender@example.test";
    const incoming = (key: string) =>
      system.botEmailMessage.create({
        data: {
          spaceId: owner.spaceId,
          botId: bot.id,
          threadId,
          key,
          fromAddress: sender,
          fromName: "Sender",
          verified: true,
          to: [address],
          cc: [],
          subject: "Quantity",
          text: "How many?",
          replyState: "candidate",
        },
      });
    const publishSpaceChange = vi.fn(async () => {});
    const reply = (id: string, send: () => Promise<void>) =>
      runAsTenant(owner, () =>
        sendBotEmailCore(
          {
            prisma,
            events: { publishSpaceChange },
            inboundEmailDomain: DOMAIN,
            email: {
              describe: () => ({
                id: "fixture",
                contractVersion: "1",
                adapterVersion: "1",
                capabilities: { transactional: true },
              }),
              send,
            },
          },
          {
            actor: owner,
            bot,
            to: [sender],
            approvedRecipients: [sender],
            text: "Two",
            inReplyToMessageId: id,
          },
        ),
      );
    const first = await incoming("first");
    const failed = await reply(first.id, async () => {
      throw new Error("transport timeout");
    });
    expect(failed).toMatchObject({ ok: false, code: "send_failed" });
    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith(
      proactiveScope(owner.spaceId, owner.userId),
      "proactive",
    );
    expect(await system.botEmailMessage.count({ where: { botId: bot.id, sent: true } })).toBe(0);
    const second = await incoming("second");
    expect((await reply(second.id, async () => {})).ok).toBe(true);
    expect(publishSpaceChange).toHaveBeenCalledTimes(2);
    const state = (id: string) => system.botEmailMessage.findUniqueOrThrow({ where: { id } });
    expect((await state(first.id)).replyState).toBe("uncertain");
    expect((await state(second.id)).replyState).toBe("sent");
  });

  it("guards against archiving an unseen reply via throughMessageId", async () => {
    const owner = await signup("race-guard");
    const { bot } = await createBotWithEmail(owner, "GuardBot");
    const provider = new BotMailProvider({ prisma, inboundEmailDomain: DOMAIN });

    const m1 = await system.botEmailMessage.create({
      data: {
        spaceId: owner.spaceId,
        botId: bot.id,
        key: `g1-${suffix}`,
        threadId: `thr-guard-${suffix}`,
        fromAddress: "bob@ext.test",
        fromName: "Bob",
        verified: true,
        to: ["guard@bots.test"],
        cc: [],
        subject: "Update",
        text: "First message",
        receivedAt: new Date("2026-01-01T10:00:00Z"),
      },
    });
    // Unseen reply arrives after the user loaded m1.
    const m2 = await system.botEmailMessage.create({
      data: {
        spaceId: owner.spaceId,
        botId: bot.id,
        key: `g2-${suffix}`,
        threadId: `thr-guard-${suffix}`,
        fromAddress: "bob@ext.test",
        fromName: "Bob",
        verified: true,
        to: ["guard@bots.test"],
        cc: [],
        subject: "Re: Update",
        text: "Urgent follow-up!",
        receivedAt: new Date("2026-01-01T10:01:00Z"),
      },
    });

    await runAsTenant(owner, () =>
      provider.setThreadState(owner, {
        mailboxId: bot.id,
        threadId: `thr-guard-${suffix}`,
        throughMessageId: m1.id,
        archived: true,
        read: true,
      }),
    );

    const [afterM1, afterM2] = await Promise.all([
      system.botEmailMessage.findUniqueOrThrow({ where: { id: m1.id } }),
      system.botEmailMessage.findUniqueOrThrow({ where: { id: m2.id } }),
    ]);
    expect(afterM1.archivedAt).not.toBeNull();
    expect(afterM1.readAt).not.toBeNull();
    // Unseen reply stays active and unread in the inbox!
    expect(afterM2.archivedAt).toBeNull();
    expect(afterM2.readAt).toBeNull();

    const inbox = await runAsTenant(owner, () =>
      provider.listThreads(owner, { mailboxId: bot.id, folder: "inbox" }),
    );
    expect(inbox).toHaveLength(1);
    expect(inbox[0]?.unread).toBe(true);
  });
});
