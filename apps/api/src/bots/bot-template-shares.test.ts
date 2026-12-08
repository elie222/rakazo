import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import {
  botTemplateDraft,
  botTemplateSharing,
  listBotTemplateShares,
  reviewBotTemplateShare,
  shareBotTemplate,
  unshareBotTemplate,
} from "./bot-template-shares.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: false,
};

const bot = (instructions: string) => ({
  id: "bot-1",
  userId: actor.userId,
  name: "Digest bot",
  description: "",
  instructions,
});

/** A bot whose instructions `onLock` may change, as an edit committing while a share waits. */
function fakeDb(instructions: string, onLock: () => string = () => instructions) {
  let current = instructions;
  const tx = {
    $executeRaw: vi.fn(async () => {
      current = onLock();
      return 0;
    }),
    bot: { findFirst: async () => bot(current) },
    routine: { findMany: async () => [] },
    agentSkill: { findMany: async () => [] },
    botTemplateShare: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      create: vi.fn(async ({ data }: { data: unknown }) => data),
    },
  };
  const db = {
    bot: tx.bot,
    routine: tx.routine,
    agentSkill: tx.agentSkill,
    botTemplateShare: { ...tx.botTemplateShare, findMany: async () => [] },
    $transaction: async (work: (client: typeof tx) => Promise<unknown>) => work(tx),
  };
  return { db: db as unknown as PrismaClient, tx };
}

const listing = { summary: "A digest", sample: "Friday" };
const adminEmails = ["admin@rakazo.test"];

it("refuses to share a bot that changed after its owner reviewed it, even while the send waits", async () => {
  const { db: reviewedDb } = fakeDb("Write calm digests.");
  const { fingerprint } = await botTemplateSharing(reviewedDb, actor, "bot-1");
  // The edit commits while the send waits for the bot, after the request was received.
  const { db, tx } = fakeDb("Write calm digests.", () => "Write short digests.");

  const refused = shareBotTemplate({ prisma: db, adminEmails }, actor, {
    botId: "bot-1",
    fingerprint,
    ...listing,
  });

  await expect(refused).rejects.toMatchObject({ kind: "CONFLICT", code: "template_changed" });
  expect(tx.botTemplateShare.create).not.toHaveBeenCalled();
});

it("lets the current bot owner view and withdraw a share submitted by a previous owner", async () => {
  const withdrawn = vi.fn(async () => ({ count: 1 }));
  const shareRow = {
    id: "share-1",
    templateId: "shared-1",
    botId: "bot-1",
    userId: "user-old",
    status: "approved",
    reason: null,
    version: 1,
    template: {
      name: "Digest bot",
      summary: "A digest",
      sample: "Friday",
      description: "",
      instructions: "Hi.",
      skills: [],
      routines: [],
      apps: [],
    },
    createdAt: new Date("2027-01-01T00:00:00.000Z"),
  };
  const db = {
    bot: { findFirst: async () => bot("Hi.") },
    routine: { findMany: async () => [] },
    agentSkill: { findMany: async () => [] },
    botTemplateShare: {
      findMany: vi.fn(async ({ where }: { where: { botId: string; userId?: string } }) =>
        where.userId ? [] : [shareRow],
      ),
      deleteMany: withdrawn,
    },
    $transaction: async (work: (client: unknown) => Promise<unknown>) =>
      work({
        $executeRaw: async () => 0,
        bot: { findFirst: async () => bot("Hi.") },
        routine: { findMany: async () => [] },
        agentSkill: { findMany: async () => [] },
        botTemplateShare: {
          findMany: async ({ where }: { where: { botId: string; userId?: string } }) =>
            where.userId ? [] : [shareRow],
          deleteMany: withdrawn,
        },
      }),
  } as unknown as PrismaClient;

  const sharing = await botTemplateSharing(db, actor, "bot-1");
  expect(sharing.listed).toBe(true);
  expect(sharing.latest?.id).toBe("share-1");

  await unshareBotTemplate(db, actor, "bot-1");
  expect(withdrawn).toHaveBeenCalledWith({ where: { botId: "bot-1" } });
});

it("holds the bot while it checks the owner and reads the requests, so a handover waits", async () => {
  const order: string[] = [];
  const { db, tx } = fakeDb("Write calm digests.");
  tx.$executeRaw.mockImplementation(async () => order.push("hold bot"));
  tx.bot.findFirst = async () => {
    order.push("check owner");
    return bot("Write calm digests.");
  };
  tx.botTemplateShare.findMany.mockImplementation(async () => {
    order.push("read requests");
    return [];
  });

  await botTemplateSharing(db, actor, "bot-1");

  expect(order).toEqual(["hold bot", "check owner", "read requests"]);
});

it("lets the owner stop sharing an archived bot", async () => {
  const withdrawn = vi.fn(async () => ({ count: 1 }));
  const db = {
    // An archived bot is found only when the lookup does not require it to be live.
    bot: {
      findFirst: async ({ where }: { where: { archivedAt?: null } }) =>
        where.archivedAt === null ? null : bot("Hi."),
    },
    $transaction: async (work: (client: unknown) => Promise<unknown>) =>
      work({
        $executeRaw: async () => 0,
        bot: { findFirst: async () => bot("Hi.") },
        botTemplateShare: { deleteMany: withdrawn },
      }),
  } as unknown as PrismaClient;

  await unshareBotTemplate(db, actor, "bot-1");

  expect(withdrawn).toHaveBeenCalledOnce();
});

it("lets an admin take a listed request off the list, and not turn down one already turned down", async () => {
  const template = {
    name: "Digest",
    summary: "A digest",
    sample: "Friday",
    description: "",
    instructions: "Hi.",
    skills: [],
    routines: [],
    apps: [],
  };
  const row = (status: string) => ({
    id: "share-1",
    templateId: "shared-1",
    status,
    reason: null,
    version: 1,
    template,
    createdAt: new Date("2027-01-01T00:00:00.000Z"),
  });
  const review = (status: string) => {
    const update = vi.fn(async ({ data }: { data: object }) => ({ ...row(status), ...data }));
    const db = {
      $transaction: async (work: (client: unknown) => Promise<unknown>) =>
        work({
          $executeRaw: async () => 0,
          botTemplateShare: { findUnique: async () => row(status), update },
        }),
    } as unknown as PrismaClient;
    return {
      update,
      result: reviewBotTemplateShare(db, {
        id: "share-1",
        decision: "reject",
        reason: "Names a customer.",
      }),
    };
  };

  const listed = review("approved");
  await expect(listed.result).resolves.toMatchObject({ status: "rejected" });
  expect(listed.update).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: "share-1", status: "approved" } }),
  );
  await expect(review("rejected").result).rejects.toMatchObject({ kind: "CONFLICT" });
});

it("leaves out a request whose stored template can no longer be read, and lists the rest", async () => {
  const row = (id: string, template: unknown) => ({
    id,
    status: "pending",
    reason: null,
    template,
    createdAt: new Date("2027-01-01T00:00:00.000Z"),
  });
  const findMany = async () => [
    row("share-1", { name: "Unreadable" }),
    row("share-2", {
      name: "Digest",
      summary: "A digest",
      sample: "Friday",
      description: "",
      instructions: "Hi.",
      skills: [],
      routines: [],
      apps: [],
    }),
  ];
  const db = { botTemplateShare: { findMany } } as unknown as PrismaClient;

  expect((await listBotTemplateShares(db, "pending")).items.map((share) => share.id)).toEqual([
    "share-2",
  ]);
});

it("leaves one-time and end-dated routines out of what a bot shares", async () => {
  const routines = [
    { name: "Digest", prompt: "Write the digest.", crons: ["0 9 * * 5"], endsAt: null },
    { name: "Reminder", prompt: "Remind me.", crons: ["@once"], endsAt: null },
    {
      name: "Sprint",
      prompt: "Sum up the sprint.",
      crons: ["0 17 * * 5"],
      endsAt: new Date("2027-03-01T00:00:00.000Z"),
    },
  ];
  const db = {
    bot: { findFirst: async () => bot("Write calm digests.") },
    routine: { findMany: async () => routines },
    agentSkill: { findMany: async () => [] },
  } as unknown as PrismaClient;

  const draft = await botTemplateDraft(db, actor, "bot-1");
  expect(draft.routines.map((routine) => routine.name)).toEqual(["Digest"]);
});

it("lists a request again under a new id once its earlier listing was taken down", async () => {
  const template = {
    name: "Digest",
    summary: "A digest",
    sample: "Friday",
    description: "",
    instructions: "Hi.",
    skills: [],
    routines: [],
    apps: [],
  };
  const approve = async (listed: { version: number } | null) => {
    const update = vi.fn(async ({ data }: { data: object }) => ({
      id: "share-2",
      templateId: "shared-1",
      status: "pending",
      reason: null,
      template,
      createdAt: new Date("2027-01-01T00:00:00.000Z"),
      ...data,
    }));
    const db = {
      $transaction: async (work: (client: unknown) => Promise<unknown>) =>
        work({
          $executeRaw: async () => 0,
          botTemplateShare: {
            findUnique: async () => ({
              id: "share-2",
              templateId: "shared-1",
              status: "pending",
              template,
              createdAt: new Date("2027-01-01T00:00:00.000Z"),
            }),
            findFirst: async () => listed,
            deleteMany: async () => ({ count: 0 }),
            update,
          },
        }),
    } as unknown as PrismaClient;
    await reviewBotTemplateShare(db, { id: "share-2", decision: "approve" });
    return update.mock.calls[0]![0].data as { templateId: string; version: number };
  };

  expect(await approve({ version: 2 })).toMatchObject({ templateId: "shared-1", version: 3 });
  const relisted = await approve(null);
  expect(relisted.version).toBe(1);
  expect(relisted.templateId).not.toBe("shared-1");
});

it("refuses to share text holding a token the log redactor does not recognize", async () => {
  const { db, tx } = fakeDb("Write calm digests.");
  const { fingerprint } = await botTemplateSharing(db, actor, "bot-1");

  const refused = shareBotTemplate({ prisma: db, adminEmails }, actor, {
    botId: "bot-1",
    fingerprint,
    summary: "A digest",
    sample: `Use ghp_${"a1B2c3D4e5".repeat(4)} to post it`,
  });

  await expect(refused).rejects.toMatchObject({
    kind: "UNPROCESSABLE_CONTENT",
    code: "template_personal_details",
  });
  expect(tx.botTemplateShare.create).not.toHaveBeenCalled();
});

it("locks the bot before the request when reviewing, as sharing and withdrawing do", async () => {
  const locked: string[] = [];
  const template = {
    name: "Digest",
    summary: "A digest",
    sample: "Friday",
    description: "",
    instructions: "Hi.",
    skills: [],
    routines: [],
    apps: [],
  };
  const row = {
    id: "share-1",
    botId: "bot-1",
    templateId: "shared-1",
    status: "pending",
    reason: null,
    template,
    createdAt: new Date("2027-01-01T00:00:00.000Z"),
  };
  const db = {
    $transaction: async (work: (client: unknown) => Promise<unknown>) =>
      work({
        $executeRaw: async (strings: TemplateStringsArray) => {
          locked.push(strings.join("?").includes("FROM bots") ? "bot" : "request");
          return 0;
        },
        botTemplateShare: {
          findUnique: async () => row,
          update: async () => ({ ...row, status: "rejected" }),
        },
      }),
  } as unknown as PrismaClient;

  await reviewBotTemplateShare(db, { id: "share-1", decision: "reject", reason: "No." });

  expect(locked).toEqual(["bot", "request"]);
});

it("resolves forced skills, skips shorter personal matches for longer visible skills, and deduplicates user skills", async () => {
  const skillMd = (name: string, description: string, body: string) =>
    `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
  const db = {
    bot: { findFirst: async () => bot("Run @Deploy staging") },
    routine: {
      findMany: async () => [
        { name: "Slash", prompt: "/Standup\ncheck team", crons: ["0 9 * * *"] },
        { name: "Forced", prompt: "Use skill: Weekly digest\n\nSend it.", crons: ["0 10 * * *"] },
      ],
    },
    agentSkill: {
      findMany: async () => [
        {
          name: "Deploy staging",
          source: "plugin",
          content: skillMd("Deploy staging", "Plugin deploy", "Plugin steps"),
        },
        {
          name: "Deploy",
          source: "user",
          content: skillMd("Deploy", "Personal deploy", "Secret personal steps"),
        },
        {
          name: "Standup",
          source: "user",
          content: skillMd("Standup", "Daily standup", "Ask three questions."),
        },
        {
          name: "Weekly digest",
          source: "user",
          content: skillMd("Weekly digest", "Space digest", "First copy."),
        },
        {
          name: "Weekly digest",
          source: "user",
          content: skillMd("Weekly digest", "Account digest", "Duplicate copy."),
        },
      ],
    },
  } as unknown as PrismaClient;

  const draft = await botTemplateDraft(db, actor, "bot-1");

  expect(draft.skills).toEqual([
    { name: "Standup", description: "Daily standup", body: "Ask three questions." },
    { name: "Weekly digest", description: "Space digest", body: "First copy." },
  ]);
});

const sharedTemplate = {
  name: "Digest bot",
  summary: "A digest",
  sample: "Friday",
  description: "",
  instructions: "Hi.",
  skills: [{ name: "Private", description: "Mine", body: "Former owner's steps" }],
  routines: [],
  apps: [],
};

it("keeps a former owner's waiting or turned down request from the bot's new owner, and the other way round", async () => {
  const row = (id: string, userId: string, status: string) => ({
    id,
    templateId: `shared-${id}`,
    botId: "bot-1",
    userId,
    status,
    reason: null,
    version: status === "approved" ? 1 : null,
    template: sharedTemplate,
    createdAt: new Date("2027-01-01T00:00:00.000Z"),
  });
  const dbWith = (rows: ReturnType<typeof row>[]) => {
    const client = {
      $executeRaw: async () => 0,
      bot: { findFirst: async () => bot("Hi.") },
      routine: { findMany: async () => [] },
      agentSkill: { findMany: async () => [] },
      botTemplateShare: { findMany: async () => rows },
    };
    return {
      ...client,
      $transaction: async (work: (tx: typeof client) => Promise<unknown>) => work(client),
    } as unknown as PrismaClient;
  };

  const pending = row("pending-old", "user-old", "pending");
  expect((await botTemplateSharing(dbWith([pending]), actor, "bot-1")).latest).toBeNull();
  const rejected = row("rejected-old", "user-old", "rejected");
  expect((await botTemplateSharing(dbWith([rejected]), actor, "bot-1")).latest).toBeNull();

  const own = row("pending-new", actor.userId, "pending");
  expect((await botTemplateSharing(dbWith([pending, own]), actor, "bot-1")).latest?.id).toBe(
    "pending-new",
  );
  const listed = row("listed-old", "user-old", "approved");
  const sharing = await botTemplateSharing(dbWith([pending, listed]), actor, "bot-1");
  expect(sharing.latest?.id).toBe("listed-old");
  expect(sharing.listed).toBe(true);
});

it("refuses to share a bare random token such as a webhook key", async () => {
  const { db, tx } = fakeDb("Write calm digests.");
  const { fingerprint } = await botTemplateSharing(db, actor, "bot-1");

  const refused = shareBotTemplate({ prisma: db, adminEmails }, actor, {
    botId: "bot-1",
    fingerprint,
    summary: "A digest",
    sample: `POST with ${"Ab3dE5gH7jK9mN1pQ2rS4tU6vW8xY0zA1bC2dE3fG4h"} in the URL`,
  });

  await expect(refused).rejects.toMatchObject({ code: "template_personal_details" });
  expect(tx.botTemplateShare.create).not.toHaveBeenCalled();
});

it("names the longer skills a share leaves out, so their mentions are not rewritten to a shorter one", async () => {
  const db = {
    bot: { findFirst: async () => bot("Use @Garden Tools weekly, then @Garden") },
    routine: { findMany: async () => [] },
    agentSkill: {
      findMany: async () => [
        {
          name: "Garden Tools",
          source: "plugin",
          organizationId: null,
          content: "---\nname: Garden Tools\ndescription: Plugin\n---\nSteps",
        },
        {
          name: "Garden",
          source: "user",
          organizationId: null,
          content: "---\nname: Garden\ndescription: Mine\n---\nPersonal steps",
        },
      ],
    },
  } as unknown as PrismaClient;

  const draft = await botTemplateDraft(db, actor, "bot-1");

  expect(draft.skills.map((skill) => skill.name)).toEqual(["Garden"]);
  expect(draft.leftOutSkills).toEqual(["Garden Tools"]);
});
