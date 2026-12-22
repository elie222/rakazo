import type { TransactionalEmailProvider } from "@rakazo/adapter-kit";
import { EmailRecipientRejectedError } from "@rakazo/adapter-kit";
import type { RemoteDiskAgentHomeStore } from "@rakazo/adapters";
import { sandboxKindsWhere } from "@rakazo/adapters";
import type { HomeDeletionReason } from "@rakazo/auth";
import { emailLocale, homeDeletionEmail } from "@rakazo/auth";
import type { PrismaClient } from "@rakazo/db";
import {
  assertLeaseHeld,
  hasModelAccess,
  LeaseHeldError,
  needsBillingPortal,
  Prisma,
  runAsSystem,
  withLease,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";

const DAY_MS = 24 * 60 * 60 * 1000;
const PLAN_ENDED_DAYS = 30;
const UNUSED_DAYS = 90;
const WARNING_DAYS = 7;
const LEASE_MS = 2 * 60 * 1000;
const BATCH = 500;
/** Cleared only while nothing runs on it; a failed start leaves `error`, which nothing moves on. */
const IDLE_STATES = ["stopped", "suspended", "error"];
const NO_CREDITS = { mode: null, balanceMicros: 0n, byokFreeUntil: null };

type Account = {
  billing: {
    status: string | null;
    paidAt: Date | null;
    endedAt: Date | null;
    currentPeriodEndsAt: Date | null;
    updatedAt: Date;
  } | null;
  modelCredits: {
    mode: string | null;
    balanceMicros: bigint;
    byokFreeUntil: Date | null;
    /** The latest purchase or grant only. */
    lots: Array<{ createdAt: Date }>;
  } | null;
};
type Due = { at: Date; reason: HomeDeletionReason };
type Db = PrismaClient | Prisma.TransactionClient;
type Warning = { organizationId: string; reason: HomeDeletionReason; ids: string[] };

/**
 * When a computer's saved home becomes due for deletion: 30 days after a paid plan ended, or
 * 90 days unused without one (a trial that never paid counts as none). Use since then moves it
 * later, and so does buying credits, even ones spent before the next sweep. Null while the
 * organization can run bots (a plan, credits or a free period) or owes a payment.
 */
export function homeDeletionDue(account: Account, lastUsedAt: Date, now = new Date()): Due | null {
  if (planIsLive(account, now)) return null;
  const { billing, modelCredits } = account;
  const credited = modelCredits?.lots[0]?.createdAt;
  const since = credited ? latest(credited, lastUsedAt) : lastUsedAt;
  if (billing?.paidAt) {
    const ended = billing.endedAt ?? billing.currentPeriodEndsAt ?? billing.updatedAt;
    return { at: addDays(latest(ended, since), PLAN_ENDED_DAYS), reason: "plan-ended" };
  }
  return { at: addDays(since, UNUSED_DAYS), reason: "unused" };
}

function planIsLive({ billing, modelCredits }: Account, now: Date) {
  const status = billing?.status ?? null;
  return needsBillingPortal(status) || hasModelAccess(modelCredits ?? NO_CREDITS, status, now);
}

const candidate = {
  OR: [{ homeStorageId: { not: null } }, { homeDiskId: { not: null } }],
  // These work in a copy on a host the user or the server runs; the stored home only backs it up.
  kind: { notIn: sandboxKindsWhere((capabilities) => capabilities.storedHomeIsBackup) },
} satisfies Prisma.ComputerWhereInput;

export interface HomeRetentionDeps {
  prisma: PrismaClient;
  email: TransactionalEmailProvider;
  appUrl: string;
  /** Pulls the customer's subscription from the billing provider again. */
  syncBilling: (customerId: string) => Promise<void>;
  /** Revokes any active remote-disk mount token before retention clears the disk reference. */
  remoteDiskHome?: RemoteDiskAgentHomeStore;
  onError: (error: unknown) => void;
}

/**
 * Deletes stored homes that are past retention, emailing each organization's owner a week
 * first. Every API instance may run it: a lease keeps each email to one process, and eligibility
 * is read again right before each email and inside the deletion's transaction, so resubscribing
 * or using a bot in the meantime cancels it.
 *
 * Deleting clears the computer's pointer to its stored home, its kept versions and the key that
 * decrypts them; the worker's storage sweep then removes the unowned objects. The computer row and its provider
 * reference stay, so a provider that keeps its own disk resumes it; any other computer, or one
 * whose provider copy has expired, starts empty next time. Computers whose stored
 * home is only a backup are skipped: they work in a copy on a host. Aborting stops it
 * between emails and deletions; the next sweep picks up the rest.
 */
export function homeRetentionSweep(
  deps: HomeRetentionDeps,
): (signal: AbortSignal) => Promise<void> {
  return (signal) =>
    runAsSystem("delete saved homes past retention", async () => {
      const { prisma } = deps;
      await prisma.homeDeletionNotice.deleteMany({
        where: { computer: { NOT: candidate } },
      });
      const warnings = new Map<string, Warning>();
      const rechecked = new Set<string>();
      const remove = async (id: string, organizationId: string, reason: HomeDeletionReason) => {
        if (reason === "unused" && !rechecked.has(organizationId)) {
          await recheckPayment(deps, organizationId);
          rechecked.add(organizationId);
        }
        await removeHome(deps, id, signal);
      };
      let cursor: string | undefined;
      while (!signal.aborted) {
        const now = new Date();
        const computers = await dueDates(prisma, {}, now, cursor);
        for (const { id, organizationId, notice, due } of computers) {
          // The deletion keeps the date the email gave, unless something since moved it later.
          if (notice?.warnedAt && notice.deleteAfter && due && due.at <= notice.deleteAfter) {
            if (notice.deleteAfter <= now && !signal.aborted)
              await remove(id, organizationId, due.reason).catch(deps.onError);
            continue;
          }
          const warnable = due && due.at.getTime() <= now.getTime() + WARNING_DAYS * DAY_MS;
          if (notice && (notice.warnedAt || !warnable))
            await prisma.homeDeletionNotice.deleteMany({ where: { computerId: id } });
          if (!warnable) continue;
          const key = `${organizationId}:${due.reason}`;
          const group = warnings.get(key) ?? { organizationId, reason: due.reason, ids: [] };
          group.ids.push(id);
          warnings.set(key, group);
        }
        if (computers.length < BATCH) break;
        cursor = computers.at(-1)?.id;
      }
      // One at a time: a burst would trip the email provider's rate limit.
      for (const group of warnings.values()) {
        if (signal.aborted) return;
        await warn(deps, group).catch(deps.onError);
      }
    });
}

/**
 * Each matching computer with a stored home and the date it is due for deletion now. A computer
 * that is running or starting counts as used now.
 */
async function dueDates(db: Db, where: Prisma.ComputerWhereInput, now: Date, cursor?: string) {
  const computers = await db.computer.findMany({
    // Paging by id, not a Prisma cursor: a computer cleared on this page no longer matches, and a
    // cursor's skip would then pass over the next one.
    where: { AND: [where, candidate, cursor ? { id: { gt: cursor } } : {}] },
    select: {
      id: true,
      state: true,
      space: {
        select: {
          organizationId: true,
          organization: {
            select: {
              billing: {
                select: {
                  status: true,
                  paidAt: true,
                  endedAt: true,
                  currentPeriodEndsAt: true,
                  updatedAt: true,
                },
              },
              modelCredits: {
                select: {
                  mode: true,
                  balanceMicros: true,
                  byokFreeUntil: true,
                  lots: { select: { createdAt: true }, orderBy: { createdAt: "desc" }, take: 1 },
                },
              },
            },
          },
        },
      },
      homeDeletionNotice: { select: { warnedAt: true, deleteAfter: true } },
    },
    orderBy: { id: "asc" },
    take: BATCH,
  });
  // Only computers that could be due need their history read.
  const used = await lastUsed(
    db,
    computers
      .filter(
        (computer) =>
          IDLE_STATES.includes(computer.state) && !planIsLive(computer.space.organization, now),
      )
      .map((computer) => computer.id),
  );
  return computers.map((computer) => {
    const usedAt = used.get(computer.id);
    return {
      id: computer.id,
      organizationId: computer.space.organizationId,
      notice: computer.homeDeletionNotice,
      due: usedAt ? homeDeletionDue(computer.space.organization, usedAt, now) : null,
    };
  });
}

/**
 * The latest of each computer's creation, its last save, its bots' latest runs, and its latest
 * running stretch.
 * Each lookup reads one index entry, so the cost does not grow with run history.
 */
async function lastUsed(db: Db, ids: string[]) {
  if (!ids.length) return new Map<string, Date>();
  const rows = await db.$queryRaw<Array<{ id: string; at: Date }>>`
    SELECT c.id, GREATEST(
      c."createdAt",
      c."homeRevisionAt",
      (SELECT max((SELECT max(r."createdAt") FROM runs r WHERE r."botId" = b.id))
        FROM bots b WHERE b."computerId" = c.id),
      (SELECT GREATEST(s."startedAt", s."endedAt", s."lastSeenAt") FROM computer_runs s
        WHERE s."computerId" = c.id ORDER BY s."startedAt" DESC LIMIT 1)
    ) AS at
    FROM computers c WHERE c.id IN (${Prisma.join(ids)})`;
  return new Map(rows.map((row) => [row.id, row.at]));
}

/**
 * The date a warning sent at `sentAt` names, and when deletion may start: once that date has
 * ended in every time zone.
 */
export function deletionDates(sentAt: Date) {
  const shown = new Date(addDays(sentAt, WARNING_DAYS).setUTCHours(0, 0, 0, 0));
  return { shown, deleteAfter: addDays(shown, 2) };
}

/**
 * Emails the organization's first owner, the one who can pay, once for all its computers still
 * due for the same reason. One process emails an organization at a time; another skips it until
 * the next sweep. An interrupted send can be retried after its claim expires, and never
 * starts the deletion countdown.
 */
async function warn(deps: HomeRetentionDeps, group: Warning) {
  const { prisma } = deps;
  if (group.reason === "unused") await recheckPayment(deps, group.organizationId);
  await prisma.homeDeletionNotice.createMany({
    data: group.ids.map((computerId) => ({ computerId })),
    skipDuplicates: true,
  });
  await withLease(
    prisma,
    `home-deletion-notice:${group.organizationId}`,
    { ttlMs: LEASE_MS },
    async (lease) => {
      const underLease = <R>(write: (tx: Prisma.TransactionClient) => Promise<R>) =>
        prisma.$transaction(async (tx) => {
          await assertLeaseHeld(tx, lease);
          return write(tx);
        });
      // Read again now that the lease holds them: a plan or use since the scan cancels.
      const sentAt = new Date();
      const { shown, deleteAfter } = deletionDates(sentAt);
      const due: string[] = [];
      for (let cursor: string | undefined; ; ) {
        const page = await dueDates(
          prisma,
          { id: { in: group.ids }, homeDeletionNotice: { warnedAt: null } },
          sentAt,
          cursor,
        );
        for (const computer of page)
          if (computer.due?.reason === group.reason && computer.due.at <= deleteAfter)
            due.push(computer.id);
        if (page.length < BATCH) break;
        cursor = page.at(-1)?.id;
      }
      await underLease((tx) =>
        tx.homeDeletionNotice.deleteMany({
          where: { computerId: { in: group.ids, notIn: due }, warnedAt: null },
        }),
      );
      if (!due.length) return;
      const ownerRole = { organizationId: group.organizationId, role: { contains: "owner" } };
      const owner = await prisma.member.findFirst({
        where: ownerRole,
        orderBy: { createdAt: "asc" },
        select: { userId: true },
      });
      if (!owner) {
        getLogger().warn("home.retention.no_recipient", {
          "organization.id": group.organizationId,
          "home.retention.reason": group.reason,
          "home.retention.computers": due.length,
        });
        return;
      }
      // One owner can receive warnings from several organizations on different API processes.
      await withLease(
        prisma,
        `home-deletion-recipient:${owner.userId}`,
        { ttlMs: LEASE_MS, signal: lease.signal },
        async (recipient) => {
          const ownerWhere = { id: owner.userId, members: { some: ownerRole } };
          const user = await prisma.user.findUnique({
            where: ownerWhere,
            select: { email: true, name: true, locale: true },
          });
          if (!user) return;
          const message = await homeDeletionEmail(
            user,
            shown,
            group.reason,
            deps.appUrl,
            emailLocale(user.locale),
          );
          // Reserve the delay before dispatch so a lost lease or process cannot erase it.
          // Only the matching attempt can clear or extend it when the provider answers.
          const claim = await underLease(async (tx) => {
            await assertLeaseHeld(tx, recipient);
            const now = await databaseNow(tx);
            const until = addDays(now, 1);
            const { count } = await tx.user.updateMany({
              where: {
                ...ownerWhere,
                email: user.email,
                OR: [{ homeNoticeRetryAfter: null }, { homeNoticeRetryAfter: { lte: now } }],
              },
              data: { homeNoticeRetryAfter: until },
            });
            return count ? until : null;
          });
          if (!claim) return;
          const finish = (db: Db, homeNoticeRetryAfter: Date | null) =>
            db.user.updateMany({
              where: { id: owner.userId, email: user.email, homeNoticeRetryAfter: claim },
              data: { homeNoticeRetryAfter },
            });
          try {
            recipient.signal.throwIfAborted();
            await deps.email.send(message);
          } catch (error) {
            await finish(
              prisma,
              error instanceof EmailRecipientRejectedError
                ? addDays(await databaseNow(prisma), 1)
                : null,
            );
            throw error;
          }
          await underLease(async (tx) => {
            await assertLeaseHeld(tx, recipient);
            recipient.signal.throwIfAborted();
            if (!(await finish(tx, null)).count) return;
            await tx.homeDeletionNotice.updateMany({
              where: { computerId: { in: due }, warnedAt: null },
              data: { warnedAt: sentAt, deleteAfter },
            });
          });
        },
      );
    },
  ).catch((error: unknown) => {
    // Another process is emailing this organization or owner; the next sweep finds what it leaves.
    if (!(error instanceof LeaseHeldError)) throw error;
  });
}

/**
 * Asks the billing provider again whether an organization that subscribed but has no payment on
 * record ever paid, before its homes go as unused. Accounts that stopped billing before payments
 * were recorded have none stored, and a paid plan keeps homes longer. The checks after this one
 * read eligibility again, so a payment found here moves the date.
 */
async function recheckPayment(deps: HomeRetentionDeps, organizationId: string) {
  const account = await deps.prisma.billingAccount.findFirst({
    where: { organizationId, subscribedAt: { not: null }, paidAt: null },
    select: { customerId: true },
  });
  if (account) await deps.syncBilling(account.customerId);
}

/**
 * Clears the computer's stored home in one transaction that locks the computer and its notice
 * and reads eligibility again, so a start, a run or a plan that lands first cancels it. It also
 * locks the organization's billing and credit rows, and the organization row itself, which a new
 * billing or credit account's foreign key check waits on, so a payment either lands before the
 * read or waits for the deletion to commit.
 */
async function removeHome(deps: HomeRetentionDeps, computerId: string, signal: AbortSignal) {
  const { prisma } = deps;
  // Only revoke an active remote-disk mount token when the computer is confirmed idle and past
  // retention (so a just-started VM is never cut off), and only when a remote-disk store is active
  // (so disabling remote disks never blocks retiring expired homes and legacy archives).
  if (deps.remoteDiskHome) {
    const checkAt = new Date();
    const [eligible] = await dueDates(
      prisma,
      { id: computerId, state: { in: IDLE_STATES }, maintenanceId: null },
      checkAt,
    );
    const notice = eligible?.notice;
    const isDue = Boolean(
      eligible?.due &&
        notice?.warnedAt &&
        notice.deleteAfter &&
        notice.deleteAfter <= checkAt &&
        eligible.due.at <= notice.deleteAfter,
    );
    if (isDue) {
      const current = await prisma.computer.findFirst({
        where: {
          id: computerId,
          state: { in: IDLE_STATES },
          maintenanceId: null,
          homeDiskId: { not: null },
        },
        select: { homeKey: true, homeDiskMountTokenId: true },
      });
      if (current?.homeDiskMountTokenId) {
        await deps.remoteDiskHome.revokeActiveMountToken(
          current.homeKey,
          {
            operationId: `retention-${current.homeKey}`,
            traceId: `retention-${current.homeKey}`,
            spaceId: "system",
            userId: "system",
            signal,
          },
          current.homeDiskMountTokenId,
        );
      }
      if (current) {
        // Evict any local host cache outside the DB transaction while the remote disk is still
        // attached: if retention aborts, the remote disk keeps all files; if it commits, no stale
        // local copy remains to resurrect on next boot.
        await bestEffort(
          "evict local home cache before retention deletion",
          deps.remoteDiskHome.evictLocalCache(current.homeKey),
        );
      }
    }
  }
  const removedHomeKey = await prisma.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<
      Array<{ organizationId: string; homeKey: string; homeDiskMountTokenId: string | null }>
    >`
      SELECT s."organizationId", c."homeKey", c."homeDiskMountTokenId" FROM computers c
      JOIN home_deletion_notices n ON n."computerId" = c.id
      JOIN spaces s ON s.id = c."spaceId"
      WHERE c.id = ${computerId} FOR UPDATE OF c, n`;
    if (!locked || (deps.remoteDiskHome && locked.homeDiskMountTokenId)) return undefined;
    const { organizationId } = locked;
    await tx.$queryRaw`SELECT id FROM organization WHERE id = ${organizationId} FOR UPDATE`;
    await tx.$queryRaw`
      SELECT "organizationId" FROM billing_accounts WHERE "organizationId" = ${organizationId}
      FOR SHARE`;
    await tx.$queryRaw`
      SELECT "organizationId" FROM model_credit_accounts
      WHERE "organizationId" = ${organizationId} FOR SHARE`;
    const now = new Date();
    const [computer] = await dueDates(
      tx,
      { id: computerId, state: { in: IDLE_STATES }, maintenanceId: null },
      now,
    );
    const notice = computer?.notice;
    if (
      !computer?.due ||
      !notice?.warnedAt ||
      !notice.deleteAfter ||
      notice.deleteAfter > now ||
      computer.due.at > notice.deleteAfter
    )
      return undefined;
    await tx.computer.update({
      where: { id: computerId },
      data: {
        homeStorageId: null,
        homeStorageKey: null,
        homeStorageRevision: null,
        homeInventory: Prisma.DbNull,
        homeDiskProvider: null,
        homeDiskId: null,
        homeDiskMountTokenId: null,
        homeRevision: "empty",
        homeRevisionAt: null,
      },
    });
    await tx.computerHomeVersion.deleteMany({ where: { computerId } });
    await tx.homeDeletionNotice.delete({ where: { computerId } });
    return locked.homeKey;
  });
  if (removedHomeKey) {
    getLogger().info("home.retention.deleted", { "computer.id": computerId });
  }
}

// A different API host may check the retry deadline than the one that recorded the rejection.
async function databaseNow(db: Db) {
  const [{ now }] = await db.$queryRaw<[{ now: Date }]>`SELECT clock_timestamp() AS "now"`;
  return now;
}

function addDays(date: Date, days: number) {
  return new Date(date.getTime() + days * DAY_MS);
}

function latest(a: Date, b: Date) {
  return a > b ? a : b;
}
