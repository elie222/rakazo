import { randomBytes } from "node:crypto";
import type { InboundEmail } from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  bootstrapUserSpace,
  contentEncryptionOf,
  createDb,
  LocalKeyProvider,
  listSkippedEvents,
  masterKeysFromEnv,
  runAsSystem,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  assertEmailTrigger,
  botEmailAddress,
  botEmailAddresses,
  claimBotEmailAddress,
} from "./bot-email-address.js";
import { receiveBotEmail } from "./email-inbound.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;
const DOMAIN = "bots.test";

describePostgres("bot email addresses (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const users: string[] = [];
  const names: string[] = [];
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let system: PrismaClient;
  let sequence = 0;

  const name = (label: string) => {
    const value = `${label}-${suffix}`.toLowerCase();
    names.push(value);
    return value;
  };

  async function signup(email: string) {
    const userId = `bot-email-${++sequence}-${suffix}`;
    users.push(userId);
    await system.user.create({ data: { id: userId, name: userId, email, emailVerified: true } });
    const { spaceId } = await bootstrapUserSpace(system, { id: userId });
    return { userId, spaceId };
  }

  async function bot(owner: { userId: string; spaceId: string }) {
    const created = await system.bot.create({
      data: { spaceId: owner.spaceId, userId: owner.userId, name: "Scout", color: "blue" },
    });
    await system.thread.create({
      data: { spaceId: owner.spaceId, botId: created.id, userId: owner.userId },
    });
    return created;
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

  it("gives each name to one bot for good", async () => {
    const owner = await signup(`ada-${suffix}@example.test`);
    const first = await bot(owner);
    const second = await bot(owner);
    const scout = name("scout");

    await expect(botEmailAddress(system, DOMAIN, first.id)).resolves.toEqual({
      domain: DOMAIN,
      address: null,
    });
    await expect(botEmailAddress(system, undefined, first.id)).resolves.toBeNull();
    const [a, b] = await Promise.allSettled([
      claimBotEmailAddress(system, DOMAIN, first.id, scout),
      claimBotEmailAddress(system, DOMAIN, first.id, scout),
    ]);
    expect(a).toMatchObject({ status: "fulfilled", value: { address: `${scout}@${DOMAIN}` } });
    expect(b).toMatchObject({ status: "fulfilled" });
    await expect(claimBotEmailAddress(system, DOMAIN, second.id, scout)).rejects.toThrow(
      "That address isn't available",
    );
    await expect(claimBotEmailAddress(system, DOMAIN, first.id, name("other"))).rejects.toThrow(
      "already has an address",
    );
    await expect(assertEmailTrigger(system, DOMAIN, second.id)).rejects.toThrow(
      "Choose an email address",
    );
    await expect(assertEmailTrigger(system, DOMAIN, first.id)).resolves.toBeUndefined();

    const someoneElse = await signup(`eve-${suffix}@example.test`);
    const theirs = await bot(someoneElse);
    await claimBotEmailAddress(system, DOMAIN, theirs.id, name("theirs"));
    await expect(botEmailAddresses(system, DOMAIN, owner)).resolves.toEqual({
      domain: DOMAIN,
      addresses: [{ botId: first.id, botName: "Scout", address: `${scout}@${DOMAIN}` }],
    });
    await system.bot.update({ where: { id: first.id }, data: { archivedAt: new Date() } });
    await expect(botEmailAddresses(system, DOMAIN, owner)).resolves.toEqual({
      domain: DOMAIN,
      addresses: [],
    });

    await system.bot.delete({ where: { id: first.id } });
    await expect(claimBotEmailAddress(system, DOMAIN, second.id, scout)).rejects.toThrow(
      "That address isn't available",
    );
  });

  it("routes mail to the addressed bot's matching active routines", async () => {
    const owner = await signup(`grace-${suffix}@example.test`);
    const target = await bot(owner);
    const other = await bot(owner);
    const helper = name("helper");
    await claimBotEmailAddress(system, DOMAIN, target.id, helper);
    // Another member's routine on the owner's bot: mail runs as the owner, so it never starts.
    const member = await signup(`lin-${suffix}@example.test`);
    const routine = (
      botId: string,
      label: string,
      emailSenders: string | null,
      active = true,
      userId = owner.userId,
    ) =>
      system.routine.create({
        data: {
          spaceId: owner.spaceId,
          botId,
          userId,
          name: label,
          prompt: `Do ${label}.`,
          crons: emailSenders ? [] : ["0 8 * * *"],
          active,
          emailSenders,
        },
      });
    await routine(target.id, "mine", "owner");
    await routine(target.id, "team", "domain");
    await routine(target.id, "paused", "owner", false);
    await routine(target.id, "scheduled", null);
    await routine(other.id, "elsewhere", "owner");
    await routine(target.id, "member's", "domain", true, member.userId);

    const sendUserMessage = vi.fn(async (_input: unknown) => ({
      messageId: "m",
      runId: "r",
      seq: 1,
    }));
    const message: InboundEmail = {
      key: `<${suffix}@example.test>`,
      from: { address: `colleague-${suffix}@example.test`, name: "" },
      authenticated: true,
      senderAuthenticated: true,
      unauthenticatedReason: null,
      temporaryFailure: false,
      to: [`${helper}@${DOMAIN}`],
      cc: [],
      subject: "Hello",
      date: null,
      text: "Hi",
      wholeText: "Hi",
      modelText: "Hi",
      automated: false,
      autoGenerated: false,
      attachments: [],
      messageId: `<${suffix}@example.test>`,
      references: [],
    };
    const result = await runAsSystem("test inbound email", () =>
      receiveBotEmail(
        {
          prisma,
          events: { sendUserMessage, notify: vi.fn(async () => undefined) },
          jobs: { enqueue: vi.fn(async () => undefined) },
          domain: DOMAIN,
          secret: "unused",
          readEmail: async () => message,
        },
        `${helper}@${DOMAIN}`,
        new Uint8Array(),
      ),
    );

    expect(result).toMatchObject({ ok: true, runId: "r" });
    const prompt = (sendUserMessage.mock.calls[0]?.[0] as unknown as { prompt: string } | undefined)
      ?.prompt;
    expect(prompt).toContain('Run routine "team"');
    for (const skipped of ["mine", "paused", "scheduled", "elsewhere", "member's"]) {
      expect(prompt).not.toContain(`Run routine "${skipped}"`);
    }
    const saved = await system.botEmailMessage.findMany({ where: { botId: target.id } });
    expect(saved).toMatchObject([{ verified: true, subject: "Hello", spaceId: owner.spaceId }]);
  });

  it("starts nothing on mail that does not fit a routine's description, and shows its owner", async () => {
    const owner = await signup(`mary-${suffix}@example.test`);
    const target = await bot(owner);
    const helper = name("support");
    await claimBotEmailAddress(system, DOMAIN, target.id, helper);
    const routine = await system.routine.create({
      data: {
        spaceId: owner.spaceId,
        botId: target.id,
        userId: owner.userId,
        name: "complaints",
        prompt: "Answer it.",
        crons: [],
        active: true,
        emailSenders: "domain",
        eventFilters: { email: { description: "a customer complaint" } },
      },
    });
    const sendUserMessage = vi.fn(async (_input: unknown) => ({
      messageId: "m",
      runId: "r",
      seq: 1,
    }));
    const publishSpaceChange = vi.fn(async () => undefined);
    const fits = vi.fn(async (_question: { event: string }): Promise<boolean | undefined> => false);
    const deliver = (key: string, subject: string) =>
      runAsSystem("test inbound email", () =>
        receiveBotEmail(
          {
            prisma,
            events: { sendUserMessage, notify: vi.fn(async () => undefined), publishSpaceChange },
            jobs: { enqueue: vi.fn(async () => undefined) },
            eventJudge: { fits },
            domain: DOMAIN,
            secret: "unused",
            readEmail: async () => ({
              key: `<${key}-${suffix}@example.test>`,
              from: { address: `colleague-${suffix}@example.test`, name: "" },
              authenticated: true,
              senderAuthenticated: true,
              unauthenticatedReason: null,
              temporaryFailure: false,
              to: [`${helper}@${DOMAIN}`],
              cc: [],
              subject,
              date: null,
              text: "Hidden filler",
              wholeText: "Hidden filler",
              modelText: "See attached",
              automated: false,
              autoGenerated: false,
              attachments: [
                { name: "menu.pdf", mimeType: "application/pdf", bytes: new Uint8Array(3) },
              ],
              messageId: null,
              references: [],
            }),
          },
          `${helper}@${DOMAIN}`,
          new Uint8Array(),
        ),
      );
    const skipped = (userId = owner.userId) =>
      listSkippedEvents(
        system,
        { routineId: routine.id, spaceId: owner.spaceId, userId },
        new Date(),
      );

    await deliver("lunch", "Lunch on Friday?");
    await deliver("lunch", "Lunch on Friday?");
    expect(fits).toHaveBeenCalledOnce();
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(publishSpaceChange).toHaveBeenCalledWith(owner.spaceId, "runs");
    // It judges what a run would read: the message without its hidden text, and its files.
    expect(JSON.parse(fits.mock.calls[0]![0].event)).toMatchObject({
      subject: "Lunch on Friday?",
      text: "See attached",
      files: [{ name: "menu.pdf", mimeType: "application/pdf", size: 3 }],
    });
    const { events } = await skipped();
    expect(events).toHaveLength(1);
    expect(events[0]?.text).toContain("Lunch on Friday?");
    expect((await skipped((await signup(`other-${suffix}@example.test`)).userId)).events).toEqual(
      [],
    );

    // A new description judges the same mail again.
    fits.mockResolvedValue(true);
    await system.routine.update({
      where: { id: routine.id },
      data: { eventFilters: { email: { description: "an invitation" } } },
    });
    await deliver("lunch", "Lunch on Friday?");
    expect(sendUserMessage).toHaveBeenCalledOnce();

    // Turned off while its event was being checked.
    fits.mockImplementation(async () => {
      await system.routine.update({ where: { id: routine.id }, data: { active: false } });
      return true;
    });
    await deliver("late", "Dinner on Friday?");
    expect(sendUserMessage).toHaveBeenCalledOnce();

    // A routine without a description starts before another's check, in its own delivery.
    await system.routine.create({
      data: {
        spaceId: owner.spaceId,
        botId: target.id,
        userId: owner.userId,
        name: "every mail",
        prompt: "File it.",
        crons: [],
        active: true,
        emailSenders: "domain",
      },
    });
    await system.routine.update({ where: { id: routine.id }, data: { active: true } });
    fits.mockImplementation(async () => {
      expect(sendUserMessage).toHaveBeenCalledTimes(2);
      return true;
    });
    await deliver("both", "Refund please");
    expect(
      sendUserMessage.mock.calls.slice(1).map(([sent]) => (sent as { prompt: string }).prompt),
    ).toEqual([
      expect.stringMatching(/^Run routine "every mail"/),
      expect.stringMatching(/^Run routine "complaints"/),
    ]);
  });

  it.each(["current", "previous"])("restores %s-parser mail on redelivery", async (parser) => {
    const encrypted = createDb(databaseUrl!, {
      keyProvider: new LocalKeyProvider([
        { id: `email-${suffix}`, key: randomBytes(32) },
        ...masterKeysFromEnv(),
      ]),
      encryptContent: true,
    });
    try {
      const owner = await signup(`joan-${parser}-${suffix}@example.test`);
      const target = await bot(owner);
      const helper = name(`whole-${parser}`);
      await claimBotEmailAddress(system, DOMAIN, target.id, helper);
      const copy = (authenticated: boolean): InboundEmail => ({
        key: `<whole-${suffix}@example.test>`,
        from: { address: `stranger-${suffix}@elsewhere.test`, name: "" },
        authenticated,
        senderAuthenticated: authenticated,
        unauthenticatedReason: authenticated ? null : "signature leaves out required headers",
        temporaryFailure: false,
        to: [`${helper}@${DOMAIN}`],
        cc: [],
        subject: `Ledger ${suffix}`,
        date: null,
        ...(authenticated && parser === "previous"
          ? { text: "The start and […]", previousText: "The start […]" }
          : { text: "The start […]" }),
        wholeText: "The start and all the rest",
        modelText: "The start",
        automated: false,
        autoGenerated: false,
        attachments: [],
        messageId: null,
        references: [],
      });
      const deliver = (message: InboundEmail) =>
        runAsSystem("test inbound email", () =>
          receiveBotEmail(
            {
              prisma: encrypted.prisma,
              events: { sendUserMessage: vi.fn(), notify: vi.fn(async () => undefined) },
              jobs: { enqueue: vi.fn(async () => undefined) },
              domain: DOMAIN,
              secret: "unused",
              readEmail: async () => message,
            },
            `${helper}@${DOMAIN}`,
            new Uint8Array(),
          ),
        );
      const stored = () =>
        runAsSystem("test read", () =>
          encrypted.prisma.botEmailMessage.findMany({
            where: { botId: target.id },
            select: { text: true, searchTokens: true },
          }),
        );

      await deliver(copy(false));
      const [first] = await stored();
      await deliver(copy(true));
      const [second, ...others] = await stored();

      expect(first?.text).toBe("The start […]");
      expect(second?.text).toBe("The start and all the rest");
      expect(others).toEqual([]);
      const subject = await contentEncryptionOf(encrypted.prisma)!.messageSearchTokens(
        owner.spaceId,
        "Ledger",
        "prefix",
      );
      expect(second?.searchTokens).toEqual(expect.arrayContaining(subject.flat()));
    } finally {
      await encrypted.prisma.$disconnect();
      await encrypted.pool.end();
    }
  });

  it("tells the owner once a day when mail from their address fails the check", async () => {
    const email = `linus-${suffix}@example.test`;
    const owner = await signup(email);
    const target = await bot(owner);
    const helper = name("notice");
    await claimBotEmailAddress(system, DOMAIN, target.id, helper);
    await system.routine.create({
      data: {
        spaceId: owner.spaceId,
        botId: target.id,
        userId: owner.userId,
        name: "inbox",
        prompt: "Do inbox.",
        crons: [],
        active: true,
        emailSenders: "owner",
      },
    });
    const unverified = (from: string): InboundEmail => ({
      key: `<${from}-${suffix}>`,
      from: { address: from, name: "" },
      authenticated: false,
      senderAuthenticated: false,
      unauthenticatedReason: "no valid signature from the sender's domain",
      temporaryFailure: false,
      to: [`${helper}@${DOMAIN}`],
      cc: [],
      subject: "Hi",
      date: null,
      text: "Your code is 123456",
      wholeText: "Your code is 123456",
      modelText: "Your code is 123456",
      automated: false,
      autoGenerated: false,
      attachments: [],
      messageId: null,
      references: [],
    });
    const notify = vi.fn(async () => undefined);
    const deliver = (from: string) =>
      runAsSystem("test inbound email", () =>
        receiveBotEmail(
          {
            prisma,
            events: { sendUserMessage: vi.fn(), notify },
            jobs: { enqueue: vi.fn(async () => undefined) },
            domain: DOMAIN,
            secret: "unused",
            readEmail: async () => unverified(from),
          },
          `${helper}@${DOMAIN}`,
          new Uint8Array(),
        ),
      );

    await Promise.all([deliver(email), deliver(email)]);
    await deliver(`stranger-${suffix}@example.test`);

    const thread = await system.thread.findUniqueOrThrow({ where: { botId: target.id } });
    const notes = await system.message.findMany({
      where: { threadId: thread.id, role: "system" },
    });
    expect(notes).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(1);
    await expect(
      system.threadRead.count({ where: { threadId: thread.id, unread: true } }),
    ).resolves.toBeGreaterThan(0);
    // Both copies of the owner's message are one inbox entry; the stranger's is another.
    // Sorted after reading: the sender is stored encrypted when content encryption is on.
    const saved = await system.botEmailMessage.findMany({ where: { botId: target.id } });
    saved.sort((a, b) => a.fromAddress.localeCompare(b.fromAddress));
    expect(saved.map((row) => [row.fromAddress, row.verified, row.text])).toEqual([
      [email, false, "Your code is 123456"],
      [`stranger-${suffix}@example.test`, false, "Your code is 123456"],
    ]);
  });

  it("keeps the day's notice for the owner's chat when the bot turns private mid-delivery", async () => {
    const email = `hopper-${suffix}@example.test`;
    const owner = await signup(email);
    const target = await bot(owner);
    const helper = name("moved");
    await claimBotEmailAddress(system, DOMAIN, target.id, helper);
    await system.routine.create({
      data: {
        spaceId: owner.spaceId,
        botId: target.id,
        userId: owner.userId,
        name: "inbox",
        prompt: "Do inbox.",
        crons: [],
        active: true,
        emailSenders: "owner",
      },
    });
    const turnPrivate = async () => {
      await system.bot.update({ where: { id: target.id }, data: { conversationMode: "private" } });
    };
    // The switch commits after the delivery read the shared chat, before the notice is written.
    const switching = new Proxy(prisma, {
      get: (client, key) =>
        key === "$transaction"
          ? async (...args: Parameters<typeof prisma.$transaction>) => {
              await turnPrivate();
              return client.$transaction(...args);
            }
          : Reflect.get(client, key),
    });
    const deliver = (client: typeof prisma, key: string) =>
      runAsSystem("test inbound email", () =>
        receiveBotEmail(
          {
            prisma: client,
            events: { sendUserMessage: vi.fn(), notify: vi.fn(async () => undefined) },
            jobs: { enqueue: vi.fn(async () => undefined) },
            domain: DOMAIN,
            secret: "unused",
            readEmail: async () => ({
              key: `<${key}-${suffix}>`,
              from: { address: email, name: "" },
              authenticated: false,
              senderAuthenticated: false,
              unauthenticatedReason: "no valid signature from the sender's domain",
              temporaryFailure: false,
              to: [`${helper}@${DOMAIN}`],
              cc: [],
              subject: "Hi",
              date: null,
              text: key,
              wholeText: key,
              modelText: key,
              automated: false,
              autoGenerated: false,
              attachments: [],
              messageId: null,
              references: [],
            }),
          },
          `${helper}@${DOMAIN}`,
          new Uint8Array(),
        ),
      );
    const notes = (where: object) =>
      system.message.count({ where: { role: "system", thread: where } });

    await deliver(switching, "first");
    expect(await notes({ botId: target.id })).toBe(0);
    await deliver(prisma, "second");
    expect(await notes({ memberBotId: target.id, memberUserId: owner.userId })).toBe(1);
  });
});
