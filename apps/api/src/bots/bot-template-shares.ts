import { createHash, randomBytes } from "node:crypto";
import { BUILTIN_AGENT_SKILLS, VISIBLE_SKILL_ORDER } from "@rakazo/adapters";
import type {
  Actor,
  BotTemplate,
  BotTemplateContent,
  BotTemplateShare,
  BotTemplateShareStatus,
  BotTemplateSharing,
  ReviewBotTemplateShare,
} from "@rakazo/contracts";
import {
  BotTemplateContentSchema,
  BotTemplateSchema,
  SHARED_BOT_TEMPLATE_PREFIX,
} from "@rakazo/contracts";
import {
  ClientError,
  containsRandomToken,
  extractForcedSkillName,
  extractRoutineSkillMentions,
  isOneShotRoutineCron,
  looksLikeCredential,
  nextCronDate,
  parseSkillMd,
} from "@rakazo/core";
import type { BotTemplateShare as BotTemplateShareRow, PrismaClient } from "@rakazo/db";
import {
  JsonColumnMismatchError,
  personalOrOrganizationItemIn,
  readJsonColumn,
  reportJsonColumnOnce,
  runAsSystem,
} from "@rakazo/db";
import { redactSensitiveText } from "@rakazo/logging";

type ShareDraft = BotTemplateSharing["draft"];
type DraftDb = Pick<PrismaClient, "bot" | "routine" | "agentSkill">;

const SKILL = BotTemplateSchema.shape.skills.element;
const ROUTINE = BotTemplateSchema.shape.routines.element;
const MAX_SKILLS = 5;
const MAX_ROUTINES = 5;

/**
 * A shared bot's listing id, kept by every version while one is listed. A bot listed again after
 * it stopped sharing gets a new one, so its versions never start over under an id people saw.
 */
function newSharedTemplateId(): string {
  return `${SHARED_BOT_TEMPLATE_PREFIX}${randomBytes(12).toString("hex")}`;
}

async function ownBot(
  prisma: Pick<PrismaClient, "bot">,
  actor: Actor,
  botId: string,
  options: { archived?: boolean } = {},
) {
  const bot = await prisma.bot.findFirst({
    where: {
      id: botId,
      spaceId: actor.spaceId,
      ...(options.archived ? {} : { archivedAt: null }),
    },
    select: { id: true, userId: true, name: true, description: true, instructions: true },
  });
  if (!bot) throw new ClientError("NOT_FOUND", "That bot no longer exists.");
  // A Space's other members can chat with a bot, but only the person who made it lists it.
  if (bot.userId !== actor.userId) {
    throw new ClientError("FORBIDDEN", "Only the person who made this bot can share it.");
  }
  return bot;
}

/**
 * What sharing the bot would list: its name, description and instructions, its scheduled
 * routines, and the person's own skills those mention by `@Name` or force at the start of a
 * routine prompt. Memory, chats, files, connections, keys, models and approvals have no place in a
 * template.
 */
function hasValidRecurringCrons(crons: readonly string[]): boolean {
  const now = new Date();
  for (const cron of crons) {
    if (isOneShotRoutineCron(cron)) return false;
    try {
      nextCronDate(cron, now);
    } catch {
      return false;
    }
  }
  return true;
}

export async function botTemplateDraft(
  prisma: DraftDb,
  actor: Actor,
  botId: string,
  options: { archived?: boolean } = {},
): Promise<ShareDraft> {
  const bot = await ownBot(prisma, actor, botId, options);
  const routineRows = await prisma.routine.findMany({
    where: { botId: bot.id, userId: actor.userId },
    select: { name: true, prompt: true, crons: true, endsAt: true },
    orderBy: { createdAt: "asc" },
  });
  // Routines started by an email, webhook or other event depend on the owner's accounts, and a
  // one-time run or an end date belongs to the owner's own calendar.
  const routines = routineRows
    .flatMap(({ endsAt, ...routine }) => {
      if (endsAt || !hasValidRecurringCrons(routine.crons)) return [];
      const parsed = ROUTINE.safeParse(routine);
      return parsed.success ? [parsed.data] : [];
    })
    .slice(0, MAX_ROUTINES);
  // Match against every visible skill first so a longer plugin, org, or built-in name does not
  // fall back to a shorter personal skill, then keep only the user's own skills.
  const skillRows = await prisma.agentSkill.findMany({
    where: personalOrOrganizationItemIn(actor),
    select: { name: true, content: true, source: true, organizationId: true },
    orderBy: VISIBLE_SKILL_ORDER,
  });
  const knownSkillNames = [
    ...BUILTIN_AGENT_SKILLS.map((skill) => skill.name),
    ...skillRows.map((skill) => skill.name),
  ];
  const knownLower = new Set(knownSkillNames.map((name) => name.toLowerCase()));
  const mentionedNames = [
    ...extractRoutineSkillMentions(bot.instructions, knownSkillNames),
    ...routines.flatMap((routine) => {
      const forced = extractForcedSkillName(routine.prompt);
      if (forced && knownLower.has(forced.name.toLowerCase())) return [forced.name];
      return extractRoutineSkillMentions(routine.prompt, knownSkillNames);
    }),
  ];
  const mentioned = new Set(mentionedNames.map((name) => name.toLowerCase()));
  const seenSkills = new Set<string>();
  const skills = skillRows
    .filter((skill) => {
      const key = skill.name.toLowerCase();
      if (!mentioned.has(key) || seenSkills.has(key)) return false;
      seenSkills.add(key);
      return skill.source === "user" && !skill.organizationId;
    })
    .flatMap((skill) => {
      const parsed = parseSkillMd(skill.content);
      if ("error" in parsed) return [];
      const entry = SKILL.safeParse({
        name: skill.name,
        description: parsed.description,
        body: parsed.body.trim(),
      });
      return entry.success ? [entry.data] : [];
    })
    .slice(0, MAX_SKILLS);
  const kept = new Set(skills.map((skill) => skill.name.toLowerCase()));
  const leftOutSkills = [
    ...new Map(
      mentionedNames
        .filter((name) => !kept.has(name.toLowerCase()))
        .map((name) => [name.toLowerCase(), name]),
    ).values(),
  ]
    .filter((name) => name.length <= 64)
    .slice(0, 20);
  return {
    name: bot.name,
    description: bot.description,
    instructions: bot.instructions,
    skills,
    routines,
    ...(leftOutSkills.length ? { leftOutSkills } : {}),
  };
}

/** Names the draft an owner reviewed, so a share of a bot that changed since is refused. */
function draftFingerprint(draft: ShareDraft): string {
  return createHash("sha256").update(JSON.stringify(draft)).digest("hex");
}

/** Keys, secrets, email addresses and home folder paths that the log redactor or the credential check recognizes never go into a listing. */
function assertNothingPersonal(template: BotTemplateContent) {
  const texts = [
    template.name,
    template.summary,
    template.sample,
    template.description,
    template.instructions,
    ...template.skills.flatMap((skill) => [skill.name, skill.description, skill.body]),
    ...template.routines.flatMap((routine) => [routine.name, routine.prompt, ...routine.crons]),
  ];
  if (
    texts.some(
      (text) =>
        redactSensitiveText(text) !== text ||
        looksLikeCredential(text) ||
        containsRandomToken(text),
    )
  ) {
    throw new ClientError(
      "UNPROCESSABLE_CONTENT",
      "Remove keys, secrets, email addresses and home folder paths from this bot before sharing it.",
      "template_personal_details",
    );
  }
}

function storedContent(row: BotTemplateShareRow): BotTemplateContent {
  return readJsonColumn(
    BotTemplateContentSchema,
    row.template,
    { table: "bot_template_shares", column: "template", id: row.id },
    "reject",
  );
}

function shareDto(row: BotTemplateShareRow): BotTemplateShare {
  return {
    id: row.id,
    status: row.status as BotTemplateShareStatus,
    reason: row.reason,
    template: storedContent(row),
    createdAt: row.createdAt.toISOString(),
  };
}

/** Requests whose stored template can no longer be read are left out, so the others still list. */
function readable<T>(rows: BotTemplateShareRow[], read: (row: BotTemplateShareRow) => T): T[] {
  return rows.flatMap((row) => {
    try {
      return [read(row)];
    } catch (error) {
      if (!(error instanceof JsonColumnMismatchError)) throw error;
      reportJsonColumnOnce("A shared bot template cannot be read; it is left out", error.row);
      return [];
    }
  });
}

/** A listed request as the template people create bots from, named by its stable id. */
function listedTemplate(row: BotTemplateShareRow): BotTemplate {
  return BotTemplateSchema.parse({
    ...storedContent(row),
    id: row.templateId,
    version: row.version,
  });
}

export async function botTemplateSharing(
  prisma: PrismaClient,
  actor: Actor,
  botId: string,
): Promise<BotTemplateSharing> {
  return prisma.$transaction(async (tx) => {
    // Held while the owner is checked and the requests are read, so a bot handed to someone else
    // waits, and its former owner never reads the new owner's request.
    await tx.$executeRaw`SELECT id FROM bots WHERE id = ${botId} FOR SHARE`;
    // Allow archived bots so their owner can still see sharing state and take a listing down.
    const draft = await botTemplateDraft(tx, actor, botId, { archived: true });
    const rows = await tx.botTemplateShare.findMany({
      where: { botId },
      orderBy: { createdAt: "desc" },
    });
    const byActivity = [...rows].sort((a, b) => {
      const aTime = (a.reviewedAt ?? a.createdAt).getTime();
      const bTime = (b.reviewedAt ?? b.createdAt).getTime();
      return bTime - aTime;
    });
    return {
      draft,
      fingerprint: draftFingerprint(draft),
      latest:
        readable(
          byActivity.filter((row) => row.userId === actor.userId || row.status === "approved"),
          shareDto,
        )[0] ?? null,
      listed: rows.some((row) => row.status === "approved"),
    };
  });
}

/**
 * Asks this server's admins to list the bot as a template. A new request replaces one still
 * waiting or turned down; a listed version stays listed until the new one is approved.
 */
export async function shareBotTemplate(
  deps: { prisma: PrismaClient; adminEmails: readonly string[] },
  actor: Actor,
  input: { botId: string; fingerprint: string; summary: string; sample: string },
): Promise<BotTemplateShare> {
  if (deps.adminEmails.length === 0) {
    throw new ClientError("CONFLICT", "This server has no admins to review shared bots.");
  }
  await ownBot(deps.prisma, actor, input.botId);
  const row = await deps.prisma.$transaction(async (tx) => {
    // One request at a time per bot, so sending twice leaves one waiting.
    await tx.$executeRaw`SELECT id FROM bots WHERE id = ${input.botId} FOR UPDATE`;
    // Read once the bot is held, so what is listed is what the owner's fingerprint names.
    const draft = await botTemplateDraft(tx, actor, input.botId);
    if (draftFingerprint(draft) !== input.fingerprint) {
      throw new ClientError(
        "CONFLICT",
        "This bot changed since you opened this. Check what it shares, then send it again.",
        "template_changed",
      );
    }
    if (!draft.name.trim()) {
      throw new ClientError(
        "UNPROCESSABLE_CONTENT",
        "Give this bot a name before sharing it.",
        "template_no_name",
      );
    }
    if (!draft.instructions.trim()) {
      throw new ClientError(
        "UNPROCESSABLE_CONTENT",
        "Give this bot instructions before sharing it.",
        "template_no_instructions",
      );
    }
    const template = BotTemplateContentSchema.parse({
      ...draft,
      summary: input.summary,
      sample: input.sample,
      apps: [],
    });
    assertNothingPersonal(template);
    await tx.botTemplateShare.deleteMany({
      where: { botId: input.botId, status: { in: ["pending", "rejected"] } },
    });
    // Read after the delete, which waits for a review in progress, so it sees that approval.
    const listed = await tx.botTemplateShare.findFirst({
      where: { botId: input.botId, status: "approved" },
      select: { templateId: true },
    });
    return tx.botTemplateShare.create({
      data: {
        templateId: listed?.templateId ?? newSharedTemplateId(),
        botId: input.botId,
        userId: actor.userId,
        template,
      },
    });
  });
  return shareDto(row);
}

/** Withdraws the bot's request and takes its listing down; bots already made from it stay. */
export async function unshareBotTemplate(prisma: PrismaClient, actor: Actor, botId: string) {
  // An archived bot's listing is hidden, not gone, so its owner can still take it down.
  await ownBot(prisma, actor, botId, { archived: true });
  await prisma.$transaction(async (tx) => {
    // Waits for a request being sent, which would otherwise be added under the listing's id.
    await tx.$executeRaw`SELECT id FROM bots WHERE id = ${botId} FOR UPDATE`;
    await ownBot(tx, actor, botId, { archived: true });
    await tx.botTemplateShare.deleteMany({ where: { botId } });
  });
  return { ok: true as const };
}

/**
 * Whether any of these bots has a request or a listing. Archiving, restoring or deleting such a
 * bot hides, brings back or removes its listing, so open template lists are told to read again.
 */
export async function anySharedAsTemplate(prisma: PrismaClient, botIds: string[]) {
  if (botIds.length === 0) return false;
  const share = await prisma.botTemplateShare.findFirst({
    where: { botId: { in: botIds } },
    select: { id: true },
  });
  return share !== null;
}

const LIST_SHARES_PAGE_SIZE = 200;
const LIST_SHARES_MAX_BATCHES = 10;

type ShareKeysetCursor = { ts: Date; id: string };

function encodeShareCursor(row: BotTemplateShareRow, status: BotTemplateShareStatus): string {
  const ts = status === "pending" ? row.createdAt : (row.reviewedAt ?? row.createdAt);
  return `${ts.toISOString()}|${row.id}`;
}

function decodeShareCursor(cursor: string): ShareKeysetCursor {
  const sep = cursor.indexOf("|");
  if (sep <= 0 || sep === cursor.length - 1) {
    throw new ClientError("BAD_REQUEST", "Invalid pagination cursor.");
  }
  const ts = new Date(cursor.slice(0, sep));
  const id = cursor.slice(sep + 1);
  if (Number.isNaN(ts.getTime()) || !id) {
    throw new ClientError("BAD_REQUEST", "Invalid pagination cursor.");
  }
  return { ts, id };
}

export async function listBotTemplateShares(
  prisma: PrismaClient,
  status: BotTemplateShareStatus,
  cursor?: string,
): Promise<{ items: BotTemplateShare[]; nextCursor: string | null }> {
  const orderBy =
    status === "pending"
      ? [{ createdAt: "asc" as const }, { id: "asc" as const }]
      : [{ reviewedAt: "desc" as const }, { id: "asc" as const }];
  const results: BotTemplateShare[] = [];
  let keyset = cursor ? decodeShareCursor(cursor) : undefined;
  let lastCursor: string | null = null;
  let hasMore = false;
  for (
    let batch = 0;
    batch < LIST_SHARES_MAX_BATCHES && results.length < LIST_SHARES_PAGE_SIZE;
    batch += 1
  ) {
    const cursorWhere = keyset
      ? status === "pending"
        ? {
            OR: [{ createdAt: { gt: keyset.ts } }, { createdAt: keyset.ts, id: { gt: keyset.id } }],
          }
        : {
            OR: [
              { reviewedAt: { lt: keyset.ts } },
              { reviewedAt: keyset.ts, id: { gt: keyset.id } },
            ],
          }
      : {};
    const rows = await prisma.botTemplateShare.findMany({
      where: { status, ...cursorWhere },
      orderBy,
      take: LIST_SHARES_PAGE_SIZE + 1,
    });
    const pageHasMore = rows.length > LIST_SHARES_PAGE_SIZE;
    const pageRows = pageHasMore ? rows.slice(0, LIST_SHARES_PAGE_SIZE) : rows;
    for (const row of pageRows) {
      const parsed = readable([row], shareDto)[0];
      lastCursor = encodeShareCursor(row, status);
      keyset = {
        ts: status === "pending" ? row.createdAt : (row.reviewedAt ?? row.createdAt),
        id: row.id,
      };
      if (parsed) {
        results.push(parsed);
        if (results.length >= LIST_SHARES_PAGE_SIZE) {
          hasMore = pageHasMore || row !== pageRows.at(-1);
          break;
        }
      }
    }
    if (results.length >= LIST_SHARES_PAGE_SIZE) break;
    if (!pageHasMore) {
      hasMore = false;
      break;
    }
    hasMore = true;
  }
  return {
    items: results,
    nextCursor: hasMore ? lastCursor : null,
  };
}

/**
 * An approval lists the request as the bot's next version and retires the one before. A rejection
 * turns down a waiting request, or takes a listed one off the list.
 */
export async function reviewBotTemplateShare(
  prisma: PrismaClient,
  input: ReviewBotTemplateShare,
): Promise<BotTemplateShare> {
  // Admins review across Spaces, so run the transaction as system to lock the source bot row too.
  const row = await runAsSystem("review shared bot template across Spaces", () =>
    prisma.$transaction(async (tx) => {
      // The bot first, then the request, as sending and withdrawing take them, so none wait on each other.
      const named = await tx.botTemplateShare.findUnique({
        where: { id: input.id },
        select: { botId: true },
      });
      if (!named) throw new ClientError("NOT_FOUND", "That request was withdrawn.");
      await tx.$executeRaw`SELECT id FROM bots WHERE id = ${named.botId} FOR UPDATE`;
      // Held until the decision commits, so a second review or a new request waits for it.
      await tx.$executeRaw`SELECT id FROM bot_template_shares WHERE id = ${input.id} FOR UPDATE`;
      const share = await tx.botTemplateShare.findUnique({ where: { id: input.id } });
      if (!share) throw new ClientError("NOT_FOUND", "That request was withdrawn.");
      // A listed request can still be turned down, which takes it off the list.
      if (
        share.status === "rejected" ||
        (input.decision === "approve" && share.status !== "pending")
      ) {
        throw new ClientError("CONFLICT", "That request was already reviewed.");
      }
      if (input.decision === "reject") {
        return tx.botTemplateShare.update({
          where: { id: share.id, status: share.status },
          data: { status: "rejected", reason: input.reason, reviewedAt: new Date() },
        });
      }
      const listed = await tx.botTemplateShare.findFirst({
        where: { templateId: share.templateId, status: "approved" },
        select: { version: true },
      });
      await tx.botTemplateShare.deleteMany({
        where: { templateId: share.templateId, status: "approved" },
      });
      return tx.botTemplateShare.update({
        where: { id: share.id, status: "pending" },
        data: {
          // Listed again after being taken down, it starts over under a new id, so a preview of the
          // listing that was taken down never matches it.
          templateId: listed ? share.templateId : newSharedTemplateId(),
          status: "approved",
          reason: null,
          version: (listed?.version ?? 0) + 1,
          reviewedAt: new Date(),
        },
      });
    }),
  );
  return shareDto(row);
}

/** An archived bot's listing comes back when the bot is restored. */
const LISTED = { status: "approved", version: { not: null }, bot: { archivedAt: null } } as const;
// Listings are server-wide, so whether their bots are archived is read across Spaces.
const LISTED_READ = "list shared bot templates whose bots are not archived";

const MAX_LISTED_TEMPLATES = 100;

/** Listed community templates, newest approval first, up to a fixed number. */
export async function approvedBotTemplates(prisma: PrismaClient): Promise<BotTemplate[]> {
  const rows = await runAsSystem(LISTED_READ, () =>
    prisma.botTemplateShare.findMany({
      where: LISTED,
      orderBy: { reviewedAt: "desc" },
      take: MAX_LISTED_TEMPLATES,
    }),
  );
  return readable(rows, listedTemplate);
}

export async function findApprovedBotTemplate(
  prisma: PrismaClient,
  templateId: string,
): Promise<BotTemplate | undefined> {
  if (!templateId.startsWith(SHARED_BOT_TEMPLATE_PREFIX)) return undefined;
  const row = await runAsSystem(LISTED_READ, () =>
    prisma.botTemplateShare.findFirst({ where: { ...LISTED, templateId } }),
  );
  return row ? readable([row], listedTemplate)[0] : undefined;
}
