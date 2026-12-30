import { createHash, randomUUID } from "node:crypto";
import type { JobPublisher } from "@rakazo/adapter-kit";
import { memberComputerCleanupJob } from "@rakazo/adapter-kit";
import type { ComputerMode } from "@rakazo/contracts";
import { ComputerModeSchema } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { advisoryLock, computerQuotaLock } from "../database/advisory-locks.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { runAsSystem, runAsSystemInTransaction } from "../database/row-security.js";
import { withTransactionRetry } from "../database/transaction-retry.js";

export type { ComputerMode } from "@rakazo/contracts";

/**
 * Whether this person may act on a computer's user control. Members of a Space share its
 * computers, never a lease: the holder is who took control, or for a lease from before holders
 * were recorded, the person the computer is kept for.
 */
export function holdsUserControl(
  computer: { controlUserId?: string | null; userId?: string | null },
  userId: string,
): boolean {
  const holder = computer.controlUserId || computer.userId;
  return !holder || holder === userId;
}

export function hasActiveComputerControl(
  computer:
    | {
        controlHolder: string;
        controlLeaseId: string | null;
        controlLeaseExpiresAt: Date | null;
      }
    | null
    | undefined,
  now = new Date(),
): boolean {
  return Boolean(
    computer?.controlHolder === "user" &&
      computer.controlLeaseId &&
      computer.controlLeaseExpiresAt &&
      computer.controlLeaseExpiresAt.getTime() > now.getTime(),
  );
}

/** True when someone other than this person holds a live user lease on the computer. */
export function anotherPersonHoldsControl(
  computer: Parameters<typeof hasActiveComputerControl>[0] & {
    controlUserId?: string | null;
    userId?: string | null;
  },
  userId: string,
): boolean {
  return Boolean(
    computer && hasActiveComputerControl(computer) && !holdsUserControl(computer, userId),
  );
}

/** The query form of {@link holdsUserControl}: a computer whose user control this person holds. */
export function userControlHeldBy(userId: string): Prisma.ComputerWhereInput {
  return { OR: [{ controlUserId: userId }, { controlUserId: null, userId }] };
}

/** A member computer is laid out like a dedicated one: it serves one bot. */
export function parseComputerMode(scope: string): ComputerMode {
  if (scope === "team" || scope === "dedicated") return scope;
  if (scope === "member") return "dedicated";
  throw new Error(`Unknown computer scope: ${scope}`);
}

/**
 * How a computer is shared: a Space's Team Computer, one bot's dedicated computer, or a private
 * bot's computer for one member, which only that member's private chats with it use.
 */
type ComputerScope = ComputerMode | "member";

export type ComputerKeyInput = {
  mode: ComputerScope;
  spaceId: string;
  /**
   * Who the computer is kept for. A team computer belongs to the Space's owner, so in a Space
   * shared with others every member's bots use one Team Computer (see `teamComputerUserId`).
   */
  userId: string;
  botId?: string;
};

export function computerScopeKey(input: ComputerKeyInput) {
  if (input.mode === "team") return `team:${input.spaceId}:${input.userId}`;
  if (!input.botId) throw new Error("Dedicated computers require a bot id");
  if (input.mode === "member") return memberComputerScopeKey(input.botId, input.userId);
  return `bot:${input.botId}`;
}

export function memberComputerScopeKey(botId: string, userId: string) {
  return `member:${botId}:${userId}`;
}

/** A member computer that is being deleted: no member's key finds it again. */
export function retiredComputerScopeKey(computerId: string) {
  return `retired:${computerId}`;
}

/** Long enough for the cleanup right after commit to finish first, so the backup finds it gone. */
const MEMBER_COMPUTER_CLEANUP_BACKUP_MS = 10 * 60_000;

export type RetiredMemberComputer = { id: string; spaceId: string; userId: string };

/**
 * Takes member computers out of reach in this transaction, when their member leaves, their bot is
 * deleted or it goes back to one shared chat: a member who comes back gets a fresh one. Each gets
 * a keyed backup job that deletes it, machine and home, if the cleanup after commit does not.
 */
export async function retireMemberComputers(
  tx: Prisma.TransactionClient,
  jobs: Pick<JobPublisher, "enqueueManyIn">,
  where: Prisma.ComputerWhereInput,
): Promise<RetiredMemberComputer[]> {
  const computers = await tx.computer.findMany({
    where: { ...where, scope: "member" },
    select: { id: true, spaceId: true, userId: true },
  });
  if (computers.length === 0) return [];
  const ids = computers.map((computer) => computer.id);
  // Off its bot too, so nothing that finds a member's computer by its bot still reaches this one.
  await tx.$executeRaw`
    UPDATE computers SET "scopeKey" = 'retired:' || id, "memberBotId" = NULL WHERE id = ANY(${ids})`;
  const at = new Date(Date.now() + MEMBER_COMPUTER_CLEANUP_BACKUP_MS);
  await jobs.enqueueManyIn(
    tx,
    computers.map(({ id, spaceId, userId }) =>
      memberComputerCleanupJob({ spaceId, userId, computerId: id }, at),
    ),
  );
  return computers;
}

/**
 * Sandbox providers receive the home key as the computer's bot id, and the Docker supervisor
 * keeps only its first 40 characters in container names, so a team key is a fixed-length
 * digest that stays distinct per space and user. Migration 20261021000000 computes the same
 * value in SQL. Team computers created before the per-user split keep `team-<spaceId>`.
 */
export function computerHomeKey(input: ComputerKeyInput) {
  if (input.mode === "team") {
    const digest = createHash("sha256")
      .update(`${input.spaceId}:${input.userId}`)
      .digest("hex")
      .slice(0, 32);
    return `team-${digest}`;
  }
  if (!input.botId) throw new Error("Dedicated computers require a bot id");
  // Each member's computer gets a new home, so one made again never meets the files of the one
  // before, which are deleted after its row.
  if (input.mode === "member") return `member-${randomUUID().replaceAll("-", "")}`;
  return input.botId;
}

/**
 * Runs that work on this computer. A member's computer serves its private bot's runs in that
 * member's own chat, and its background helpers started from there (see privateMemberOfRun); any
 * other computer serves its bots' other runs.
 */
export function runsOnComputer(computer: {
  id: string;
  scope: string;
  userId: string;
  memberBotId?: string | null;
}): Prisma.RunWhereInput {
  if (computer.scope !== "member")
    // A member's chat never works on a shared computer, even once its bot is shared again.
    return { bot: { computerId: computer.id }, NOT: memberChatRuns({ not: null }) };
  if (!computer.memberBotId) return { id: { in: [] } };
  return { botId: computer.memberBotId, ...memberChatRuns(computer.userId) };
}

function memberChatRuns(member: string | Prisma.StringNullableFilter): Prisma.RunWhereInput {
  return {
    OR: [
      { thread: { memberUserId: member } },
      {
        thread: { helperBotId: { not: null } },
        sourceMessage: { thread: { memberUserId: member } },
      },
    ],
  };
}

/** Computers a bot runs on: the one it is linked to, or a member's computer for it. */
export function computerServesBot(
  botId: string,
  bot: Prisma.BotWhereInput = {},
): Prisma.ComputerWhereInput {
  return {
    OR: [
      { bots: { some: { id: botId, archivedAt: null, ...bot } } },
      {
        scope: "member",
        memberBot: { id: botId, archivedAt: null, conversationMode: "private", ...bot },
      },
    ],
  };
}

/** The home of a space's one Team Computer from before each person got their own. */
export function legacyTeamHomeKey(spaceId: string) {
  return `team-${spaceId}`;
}

type ComputerDb = Pick<PrismaClient, "computer">;

/**
 * The person a Space's Team Computer is kept for: its owner. Members of a shared Space use the
 * owner's, so the Space has one computer and one browser whoever made the bot.
 */
export async function teamComputerUserId(
  db: Pick<PrismaClient, "spaceMember">,
  input: { spaceId: string; userId: string },
): Promise<string> {
  const owner = await db.spaceMember.findFirst({
    where: { spaceId: input.spaceId, role: { contains: "owner" } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { userId: true },
  });
  return owner?.userId ?? input.userId;
}
type ComputerTx = Pick<Prisma.TransactionClient, "computer" | "$queryRaw">;
type ComputerClient = ComputerDb & Partial<Pick<PrismaClient, "$transaction" | "$queryRaw">>;
type RestoreTx = ComputerTx & Pick<Prisma.TransactionClient, "bot">;
type RestoreClient = ComputerClient & Pick<PrismaClient, "bot">;
type ExecutionLeaseDb = Pick<PrismaClient, "computerExecutionLease">;

/**
 * Per-user ceiling on Computer records that still back a live bot, or 0 when unset.
 *
 * Each Computer row becomes a sandbox container once provisioned, so an unbounded
 * record count means an unbounded container fleet for one user. A team computer is
 * one row per space and user, shared by that user's bots there, and counts once, not per bot.
 */
export function resolveMaxComputersPerUser(
  value = process.env.SANDBOX_MAX_COMPUTERS_PER_USER,
): number {
  if (value === undefined || value.trim() === "" || value.trim() === "0") return 0;
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error(
      "SANDBOX_MAX_COMPUTERS_PER_USER must be a positive integer, or 0 for no configured cap",
    );
  }
  return limit;
}

/** The computer a new bot gets when its request names none: COMPUTER_DEFAULT_MODE, else Team. */
export function resolveDefaultComputerMode(
  value = process.env.COMPUTER_DEFAULT_MODE,
): ComputerMode {
  const mode = ComputerModeSchema.safeParse(value?.trim() || "team");
  if (!mode.success) {
    throw new Error(`COMPUTER_DEFAULT_MODE must be ${ComputerModeSchema.options.join(" or ")}`);
  }
  return mode.data;
}

/**
 * A new bot's computer runs on the host machine once someone chose "this Mac". Only the local
 * route saves that choice, and the API clears it under a provider that cannot offer it.
 */
export function newComputerKind(envKind: string, computerHost: string | null | undefined) {
  return computerHost === "this-mac" ? "desktop" : envKind;
}

export class ComputerLimitError extends ClientError {
  constructor(limit: number) {
    super("BAD_REQUEST", `User computer limit (${limit}) reached`);
    this.name = "ComputerLimitError";
  }
}

/**
 * Computers a user still backs with a live (non-archived) bot.
 *
 * excludeBotId drops one bot's current reference: a bot being re-linked to a
 * new computer in the same transaction leaves its old row behind, so that
 * intermediate reference must not count against the final live set.
 */
async function countInUseComputersForUser(
  prisma: ComputerDb & Partial<Pick<PrismaClient, "$queryRaw">>,
  userId: string,
  excludeBotId?: string,
): Promise<number> {
  const count = () =>
    prisma.computer.count({
      where: {
        userId,
        OR: [
          {
            bots: {
              some: excludeBotId
                ? { archivedAt: null, id: { not: excludeBotId } }
                : { archivedAt: null },
            },
          },
          { scope: "member", memberBot: { archivedAt: null, conversationMode: "private" } },
        ],
      },
    });
  // The quota is per person, so it counts the computers of all their Spaces.
  const reason = "computer quota across the user's Spaces";
  return prisma.$queryRaw
    ? runAsSystemInTransaction(prisma as Pick<PrismaClient, "$queryRaw">, reason, count)
    : runAsSystem(reason, count);
}

/**
 * Serialize existence check + in-use count + Computer create for one user.
 * Seed 1 keeps this keyspace apart from lockSpaceForContentCreation (seed 0).
 */
async function lockUserForComputerQuota(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  userId: string,
): Promise<void> {
  await advisoryLock(tx, computerQuotaLock(userId));
}

/**
 * A restore re-links the bot to its Computer row, which reactivates the quota
 * if that row was only referenced by archived bots (the dedicated case; a team
 * row shared with live bots keeps counting).
 */
export async function assertComputerQuotaForRestore(
  prisma: ComputerDb,
  input: { userId: string; computerId: string },
): Promise<void> {
  const limit = resolveMaxComputersPerUser();
  if (limit <= 0) return;
  // If another live bot already references this row (a team computer shared
  // by the user's bots in the space), restoring this bot adds nothing to the count.
  const alreadyLive = await prisma.computer.count({
    where: {
      id: input.computerId,
      bots: { some: { archivedAt: null } },
    },
  });
  if (alreadyLive > 0) return;
  const inUse = await countInUseComputersForUser(prisma, input.userId);
  if (inUse >= limit) throw new ComputerLimitError(limit);
}

/**
 * Unarchive a bot while holding the same per-user quota lock as create.
 *
 * Concurrent restores of archived bots on distinct computers can both pass an
 * unlocked count when one slot remains; the lock covers count + archivedAt
 * clear so only one of those restores can consume the last slot.
 */
export async function restoreBotUnderComputerQuota(
  prisma: RestoreClient,
  input: { userId: string; botId: string; computerId: string },
): Promise<void> {
  const limit = resolveMaxComputersPerUser();

  async function restore(tx: RestoreTx) {
    if (limit > 0) {
      await lockUserForComputerQuota(tx, input.userId);
      await assertComputerQuotaForRestore(tx, input);
    }
    await tx.bot.update({ where: { id: input.botId }, data: { archivedAt: null } });
  }

  if (isTransactionClient(prisma)) {
    return restore(prisma);
  }
  if (limit <= 0) {
    await prisma.bot.update({ where: { id: input.botId }, data: { archivedAt: null } });
    return;
  }
  if (typeof prisma.$transaction === "function") {
    return withTransactionRetry(() => prisma.$transaction!((tx) => restore(tx)));
  }
  throw new Error("Computer quota enforcement requires a Prisma transaction");
}

/** Unarchives a bot inside an active transaction, enforcing computer quota when it owns one. */
export async function restoreArchivedBotInTransaction(
  tx: RestoreTx,
  bot: { id: string; computer: { id: string; userId: string } | null },
): Promise<void> {
  if (bot.computer) {
    await restoreBotUnderComputerQuota(tx, {
      userId: bot.computer.userId,
      botId: bot.id,
      computerId: bot.computer.id,
    });
  } else {
    await tx.bot.update({ where: { id: bot.id }, data: { archivedAt: null } });
  }
}

/** Expire leases as fencing tombstones so the next acquire increments fence. */
export async function expireComputerExecutionLeases(
  prisma: ExecutionLeaseDb,
  where: Prisma.ComputerExecutionLeaseWhereInput,
): Promise<void> {
  await prisma.computerExecutionLease.updateMany({
    where,
    data: { expiresAt: new Date(0) },
  });
}

async function upsertComputerRecord(
  prisma: ComputerDb,
  input: {
    mode: ComputerScope;
    spaceId: string;
    userId: string;
    botId?: string;
    kind: string;
  },
  scopeKey: string,
) {
  return prisma.computer.upsert({
    where: { scopeKey },
    create: {
      spaceId: input.spaceId,
      userId: input.userId,
      scope: input.mode,
      scopeKey,
      homeKey: await availableHomeKey(prisma, input, scopeKey),
      kind: input.kind,
      ...(input.mode === "member" && { memberBotId: input.botId }),
    },
    update: {},
  });
}

/**
 * The usual home key, unless another computer already holds it: a team computer handed to a
 * space's owner when this person left keeps its home, and with it the files. Coming back,
 * the person gets a new home of the same length.
 */
async function availableHomeKey(
  prisma: ComputerDb,
  input: ComputerKeyInput,
  scopeKey: string,
): Promise<string> {
  const homeKey = computerHomeKey(input);
  if (input.mode !== "team") return homeKey;
  const holder = await prisma.computer.findUnique({
    where: { homeKey },
    select: { scopeKey: true },
  });
  if (!holder || holder.scopeKey === scopeKey) return homeKey;
  const digest = createHash("sha256")
    .update(`${input.spaceId}:${input.userId}:${randomUUID()}`)
    .digest("hex")
    .slice(0, 32);
  return `team-${digest}`;
}

async function ensureComputerRecordWithQuota(
  tx: ComputerTx,
  input: {
    mode: ComputerScope;
    spaceId: string;
    userId: string;
    botId?: string;
    kind: string;
  },
  limit: number,
  scopeKey: string,
) {
  await lockUserForComputerQuota(tx, input.userId);
  // Reusing an idle team or dedicated row brings it back into the live set.
  const existing = await tx.computer.findUnique({
    where: { scopeKey },
    select: { _count: { select: { bots: { where: { archivedAt: null } } } } },
  });
  if (!existing || (input.mode !== "member" && existing._count.bots === 0)) {
    // When setBotComputer switches computers, this bot's current reference leaves
    // the live set when the link commits, so exclude it or a transaction ending
    // with exactly one active computer is refused at cap 1. createBot links the
    // chosen computer directly, so it has no current reference to exclude, and a member
    // computer is no bot's link.
    const inUse = await countInUseComputersForUser(
      tx,
      input.userId,
      input.mode === "member" ? undefined : input.botId,
    );
    // The target row itself will be referenced by this bot after the link, so
    // the post-transaction set is one more than the remaining live set.
    if (inUse + 1 > limit) throw new ComputerLimitError(limit);
  } else if (
    input.mode === "member" &&
    (await countInUseComputersForUser(tx, input.userId)) > limit
  ) {
    // A member's computer stops counting while its bot is archived, so restoring the bot can
    // leave its member over the limit; it waits until they free one.
    throw new ComputerLimitError(limit);
  }
  return upsertComputerRecord(tx, input, scopeKey);
}

function isTransactionClient(prisma: ComputerClient): prisma is ComputerTx {
  return typeof prisma.$queryRaw === "function" && typeof prisma.$transaction !== "function";
}

export async function ensureComputerRecord(
  prisma: ComputerClient,
  input: {
    mode: ComputerScope;
    spaceId: string;
    userId: string;
    botId?: string;
    kind: string;
  },
) {
  const limit = resolveMaxComputersPerUser();
  const scopeKey = computerScopeKey(input);
  if (limit <= 0) return upsertComputerRecord(prisma, input, scopeKey);

  // Cap is set: hold a per-user advisory lock across find + count + create so
  // concurrent creates for different spaces cannot both pass the check.
  if (isTransactionClient(prisma)) {
    return ensureComputerRecordWithQuota(prisma, input, limit, scopeKey);
  }
  if (typeof prisma.$transaction === "function") {
    return withTransactionRetry(() =>
      prisma.$transaction!((tx) => ensureComputerRecordWithQuota(tx, input, limit, scopeKey)),
    );
  }
  throw new Error("Computer quota enforcement requires a Prisma transaction");
}
