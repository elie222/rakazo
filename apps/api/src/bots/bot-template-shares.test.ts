import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import {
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

const listing = { summary: "A digest", sample: "Friday", apps: [] };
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

it("lets the owner stop sharing an archived bot", async () => {
  const withdrawn = vi.fn(async () => ({ count: 1 }));
  const db = {
    // An archived bot is found only when the lookup does not require it to be live.
    bot: {
      findFirst: async ({ where }: { where: { archivedAt?: null } }) =>
        where.archivedAt === null ? null : bot("Hi."),
    },
    $transaction: async (work: (client: unknown) => Promise<unknown>) =>
      work({ $executeRaw: async () => 0, botTemplateShare: { deleteMany: withdrawn } }),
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

it("lists every approved request so an admin can reach the oldest listing", async () => {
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
  const rows = Array.from({ length: 250 }, (_, index) => ({
    id: `share-${index}`,
    status: "approved",
    reason: null,
    template,
    createdAt: new Date("2027-01-01T00:00:00.000Z"),
  }));
  const db = {
    botTemplateShare: { findMany: async ({ take }: { take?: number }) => rows.slice(0, take) },
  } as unknown as PrismaClient;

  expect(await listBotTemplateShares(db, "approved")).toHaveLength(250);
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
    apps: [],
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
