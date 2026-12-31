import type { AdapterContext, AgentHomeStore, RealtimeFanout } from "@rakazo/adapter-kit";
import { COMPUTER_BUSY_ERROR } from "@rakazo/contracts";
import {
  ACTIVE_RUN_STATUSES,
  abortableDelay,
  anySignal,
  ClientError,
  computerUsingRuns,
  isRetryableError,
  PERSON_RUN_TRIGGERS,
  pollUntil,
  WakeLatch,
} from "@rakazo/core";
import { parseScreenLeaseId, screenLeaseId } from "@rakazo/core/node/screen-lease";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  computerLeaseTopic,
  computerServesBot,
  expireComputerExecutionLeases,
  isUniqueViolation,
  lockRows,
  runsOnComputer,
  withTransactionRetry,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { ExportClaim } from "../storage/home-records.js";
export const EXECUTION_LEASE_MS = 5 * 60_000;
/**
 * Dedicated / lease-less boots never write an execution-lease row, so this stamp age is the
 * lower bound before reclaim/Reset may treat a lease-less claim as abandoned. Slow dedicated
 * boots past this window stay protected while their run worker lease still heartbeats.
 */
export const BOOT_CLAIM_STALE_MS = EXECUTION_LEASE_MS;

/**
 * Booting and suspending claims newer than an execution-lease TTL are live.
 * Older ones are abandoned: the worker died mid-transition, and Reset or a later
 * provision may reclaim them. Missing stamps fail closed (treated as live).
 */
export function isAbandonedLifecycleClaim(
  updatedAt: Date | null | undefined,
  now = Date.now(),
): boolean {
  return updatedAt instanceof Date && now - updatedAt.getTime() >= BOOT_CLAIM_STALE_MS;
}

// Control renewals can advance updatedAt without replacing the claim. Takeover
// requires a full lease, so leave half a lease for clock skew between processes.
export function suspensionWindow(start: Date) {
  return { gte: start, lt: new Date(start.getTime() + EXECUTION_LEASE_MS / 2) };
}

export function isLiveSuspending(computer: { state: string; updatedAt?: Date | null }): boolean {
  return computer.state === "suspending" && !isAbandonedLifecycleClaim(computer.updatedAt);
}

/**
 * "Nobody but us holds this computer."
 *
 * Whoever moves a computer to "booting" holds its execution lease for the whole provision,
 * renewed on the run heartbeat, so a booting row whose only live lease is our own belongs to
 * a worker that died between the claim and its own failure handler. Without reclaiming it the
 * computer stays wedged and every run on its bot retries forever.
 *
 * Used only when claiming an abandoned "booting" row. End-of-boot writes fence on the claim
 * stamp (updatedAt) instead: fencing them with this predicate too would let a second Team bot
 * lease that appears mid-provision block both activation and the failure write, leave the row
 * stuck in "booting", and destroy the valid winner's sandbox. A lease that merely expired
 * without being taken still passes, so a slow manual boot that never heartbeats keeps working.
 *
 * When screenLeaseId is absent, require that no live execution lease exists at all. Booting
 * reclaim compare-and-swaps the pre-wait updatedAt so two lease-less callers cannot both
 * match even if one re-reads the other's claim stamp during the boot wait.
 */
export function heldByNobodyElse(lease: { ownerId: string; fence: number } | null) {
  return {
    executionLeases: {
      none: {
        expiresAt: { gt: new Date() },
        ...(lease ? { NOT: { runId: lease.ownerId, fence: lease.fence } } : {}),
      },
    },
  };
}

/**
 * A live execution lease held by some OTHER bot on this computer.
 *
 * replaceComputer already holds the lease for its own bot, so "any live lease" would always
 * be true there; a shared Team Computer mid-boot for a different bot must still be refused.
 */
export async function hasForeignExecutionLease(
  prisma: PrismaClient,
  computerId: string,
  botId: string,
): Promise<boolean> {
  const live = await prisma.computerExecutionLease.findFirst({
    where: { computerId, botId: { not: botId }, expiresAt: { gt: new Date() } },
    select: { id: true },
  });
  return live !== null;
}

export function computerReplacementRuns(): Prisma.RunWhereInput {
  return { status: { in: [...ACTIVE_RUN_STATUSES] }, ...computerUsingRuns() };
}

/**
 * A live worker lease on another run that uses this computer.
 *
 * Dedicated boots never take a computer execution lease, so after BOOT_CLAIM_STALE_MS the
 * claim stamp alone would look abandoned while provision is still running. A heartbeating
 * run lease proves the provisioner is alive. exceptRunId lets a recovering continueRun
 * reclaim its own abandoned boot without treating itself as foreign.
 */
export async function hasLiveForeignRunLease(
  prisma: PrismaClient,
  computer: Parameters<typeof runsOnComputer>[0],
  exceptRunId?: string,
  now = new Date(),
): Promise<boolean> {
  const live = await prisma.run.findFirst({
    where: {
      ...computerReplacementRuns(),
      AND: [runsOnComputer(computer)],
      leaseExpiresAt: { gt: now },
      ...(exceptRunId ? { id: { not: exceptRunId } } : {}),
    },
    select: { id: true },
  });
  return live !== null;
}

export class ComputerBusyError extends ClientError {
  constructor(message = "Computer is busy") {
    super("CONFLICT", message, COMPUTER_BUSY_ERROR);
    this.name = "ComputerBusyError";
  }
}

export interface ComputerExecutionLease {
  computerId: string;
  botId: string;
  runId: string;
  fence: number;
}

export function screenLeaseIdForRun(
  lease: Pick<ComputerExecutionLease, "runId" | "fence"> | null,
  runId: string,
  fence = 0,
): string {
  return screenLeaseId(lease?.runId ?? runId, lease?.fence ?? fence);
}

/** Dedicated screen leases serialize workers and retain the fence after release. */
export async function acquireDedicatedScreenLeaseFence(
  prisma: PrismaClient,
  input: {
    computerId: string;
    runId: string;
    botId: string;
    workerId: string;
    runFence: number;
  },
): Promise<ComputerExecutionLease> {
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      // Fail fast if worker ownership or assignment is changing.
      await lockOwnedRun(tx, input);
      // One at a time: locking the computer after missing the bot can make both runs lose.
      for (const row of [{ bots: input.botId }, { computers: input.computerId }]) {
        const [locked] = await lockRows(tx, row, { wait: "skipLocked" });
        if (!locked) throw new ComputerBusyError();
      }
      // A member's computer for a private bot is no bot's link, so its own row names the bot.
      const assignedBot = await tx.bot.findFirst({
        where: {
          id: input.botId,
          computerSwitching: false,
          OR: [
            { computerId: input.computerId },
            {
              conversationMode: "private",
              memberComputers: { some: { id: input.computerId, scope: "member" } },
            },
          ],
        },
        select: { id: true },
      });
      const computer = await tx.computer.findUnique({
        where: { id: input.computerId },
        select: { scope: true },
      });
      if (!assignedBot || !computer || computer.scope === "team") throw new ComputerBusyError();
      await tx.run.update({
        where: { id: input.runId },
        data: { computerUseStartedAt: new Date() },
      });

      // An unexpired holder owns the screen until release, pause, or expiry. Keep the
      // expired row so explicit release never resets the next worker's screen fence.
      // The current worker ownership check also permits resuming this run's held takeover.
      const now = new Date();
      const expiresAt = new Date(now.getTime() + EXECUTION_LEASE_MS);
      const [existing] = await tx.computerExecutionLease.updateManyAndReturn({
        where: {
          computerId: input.computerId,
          botId: input.botId,
          OR: [{ expiresAt: { lte: now } }, { runId: input.runId }],
        },
        data: { runId: input.runId, expiresAt, fence: { increment: 1 } },
        select: { fence: true },
      });
      if (existing) {
        return {
          computerId: input.computerId,
          botId: input.botId,
          runId: input.runId,
          fence: existing.fence,
        };
      }

      // The row is another run's unexpired lease; only a computer's first lease needs the fence.
      const held = await tx.computerExecutionLease.findUnique({
        where: { computerId_botId: { computerId: input.computerId, botId: input.botId } },
        select: { id: true },
      });
      if (held) throw new ComputerBusyError();
      // Ordered and limited rather than aggregated, so Postgres reads one entry of the index.
      const latest = await tx.run.findFirst({
        where: { botId: input.botId },
        orderBy: { leaseFence: "desc" },
        select: { leaseFence: true },
      });
      const fence = Math.max(input.runFence, latest?.leaseFence ?? 0) + 1;
      try {
        const created = await tx.computerExecutionLease.create({
          data: {
            computerId: input.computerId,
            botId: input.botId,
            runId: input.runId,
            fence,
            expiresAt,
          },
          select: { fence: true },
        });
        return {
          computerId: input.computerId,
          botId: input.botId,
          runId: input.runId,
          fence: created.fence,
        };
      } catch (error) {
        if (isUniqueViolation(error)) throw new ComputerBusyError();
        throw error;
      }
    }),
  );
}

async function lockOwnedRun(
  tx: Prisma.TransactionClient,
  input: { computerId: string; runId: string; botId: string; workerId: string; runFence: number },
): Promise<void> {
  const [locked] = await lockRows(tx, { runs: input.runId }, { wait: "skipLocked" });
  if (!locked) throw new ComputerBusyError();
  const now = new Date();
  const people = [...PERSON_RUN_TRIGGERS];
  // Background work leaves a free computer to a person's run waiting for that same computer, but
  // keeps one it holds. A marked person run that the lease row names already had its turn.
  const currentRun = await tx.$queryRaw<Array<{ yieldsToPerson?: boolean }>>`
    SELECT (
      trigger <> ALL(${people})
      AND NOT EXISTS (
        SELECT 1 FROM computer_execution_leases
        WHERE "computerId" = ${input.computerId}
          AND "botId" = ${input.botId}
          AND "runId" = ${input.runId}
          AND "expiresAt" > ${now})
      AND EXISTS (
        SELECT 1 FROM runs waiting
        WHERE waiting."botId" = ${input.botId}
          AND waiting.id <> ${input.runId}
          AND waiting.status = 'running'
          AND waiting.trigger = ANY(${people})
          AND waiting."computerUseStartedAt" IS NOT NULL
          AND waiting."leaseExpiresAt" > ${now}
          AND EXISTS (
            SELECT 1 FROM bots b
            JOIN threads t ON t.id = waiting."threadId"
            LEFT JOIN messages sm ON sm.id = waiting."sourceMessageId" AND t."helperBotId" IS NOT NULL
            LEFT JOIN threads st ON st.id = sm."threadId"
            LEFT JOIN computers m ON m.scope = 'member' AND m."memberBotId" = b.id
              AND m."userId" = COALESCE(t."memberUserId", st."memberUserId")
            WHERE b.id = waiting."botId"
              AND CASE
                WHEN b."conversationMode" = 'private'
                  AND COALESCE(t."memberUserId", st."memberUserId") IS NOT NULL
                THEN m.id = ${input.computerId}
                ELSE b."computerId" = ${input.computerId}
              END)
          AND NOT EXISTS (
            SELECT 1 FROM computer_execution_leases
            WHERE "computerId" = ${input.computerId}
              AND "botId" = ${input.botId}
              AND "runId" = waiting.id))
    ) AS "yieldsToPerson"
    FROM runs
    WHERE id = ${input.runId}
      AND "botId" = ${input.botId}
      AND status = 'running'
      AND "leaseOwner" = ${input.workerId}
      AND "leaseFence" = ${input.runFence}
      AND "leaseExpiresAt" > ${now}`;
  if (currentRun.length !== 1 || currentRun[0]?.yieldsToPerson) throw new ComputerBusyError();
}

export async function acquireComputerExecutionLease(
  prisma: PrismaClient,
  input: {
    computerId: string;
    runId: string;
    botId: string;
  } & (
    | { workerId: string; runFence: number; allScopes?: never }
    | { workerId?: never; runFence?: never; allScopes?: boolean }
  ),
): Promise<ComputerExecutionLease | null> {
  const computer = await prisma.computer.findUniqueOrThrow({ where: { id: input.computerId } });
  if (computer.maintenanceId && computer.maintenanceId !== input.runId)
    throw new ComputerBusyError();
  // Runs still serialize dedicated/member screens through acquireDedicatedScreenLeaseFence.
  // Short non-run callers keep that default; watches opt in so idle sleep sees a live lease.
  if (computer.scope !== "team" && !input.allScopes) return null;
  // A run's lease taken while the computer goes to sleep turns the sleep back after its
  // checkpoint. API operations have no executing run that could, so they are refused until it ends.
  const ownsRun = input.workerId !== undefined;
  if (!ownsRun && isLiveSuspending(computer)) throw new ComputerBusyError();
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      // Only the locked current worker claim may reclaim a live same-run lease.
      // API operations have no worker claim and may acquire only new or expired leases.
      if (ownsRun) {
        await lockOwnedRun(tx, input);
        const [locked] = await lockRows(tx, { bots: input.botId }, { wait: "skipLocked" });
        const assigned =
          locked &&
          (await tx.bot.findFirst({
            where: { id: locked, computerId: input.computerId, computerSwitching: false },
            select: { id: true },
          }));
        if (!assigned) throw new ComputerBusyError();
        await tx.run.update({
          where: { id: input.runId },
          data: { computerUseStartedAt: new Date() },
        });
      }
      const now = new Date();
      const expiresAt = new Date(now.getTime() + EXECUTION_LEASE_MS);
      const [reclaimed] = await tx.computerExecutionLease.updateManyAndReturn({
        where: {
          computerId: input.computerId,
          botId: input.botId,
          OR: [{ expiresAt: { lt: now } }, ...(ownsRun ? [{ runId: input.runId }] : [])],
        },
        data: {
          runId: input.runId,
          expiresAt,
          fence: { increment: 1 },
        },
        select: { fence: true },
      });
      if (reclaimed) {
        return validateAcquiredComputerLease(
          tx,
          {
            computerId: input.computerId,
            botId: input.botId,
            runId: input.runId,
            fence: reclaimed.fence,
          },
          ownsRun,
        );
      }
      try {
        const created = await tx.computerExecutionLease.create({
          data: {
            computerId: input.computerId,
            botId: input.botId,
            runId: input.runId,
            fence: 1,
            expiresAt,
          },
          select: { fence: true },
        });
        return validateAcquiredComputerLease(
          tx,
          {
            computerId: input.computerId,
            botId: input.botId,
            runId: input.runId,
            fence: created.fence,
          },
          ownsRun,
        );
      } catch (error) {
        if (isUniqueViolation(error)) throw new ComputerBusyError();
        throw error;
      }
    }),
  );
}

async function validateAcquiredComputerLease(
  prisma: Prisma.TransactionClient,
  lease: ComputerExecutionLease,
  ownsRun: boolean,
): Promise<ComputerExecutionLease> {
  const computer = await prisma.computer.findUniqueOrThrow({
    where: { id: lease.computerId },
    select: { state: true, maintenanceId: true, updatedAt: true },
  });
  if (computer.maintenanceId && computer.maintenanceId !== lease.runId)
    throw new ComputerBusyError();
  if (computer.state !== "booting" && computer.state !== "suspending") return lease;
  if (!isAbandonedLifecycleClaim(computer.updatedAt)) {
    if (computer.state === "booting" || !ownsRun) throw new ComputerBusyError();
    return lease;
  }
  // Waiters acquire leases before provisioning. Serialize admission on a stale claim
  // so two waiters cannot each commit a lease that blocks the other's recovery.
  const [locked] = await lockRows(
    prisma,
    { computers: lease.computerId },
    { mode: "noKeyUpdate", wait: "skipLocked" },
  );
  if (!locked) throw new ComputerBusyError();
  const eligible = await prisma.computer.findFirst({
    where: {
      id: lease.computerId,
      state: computer.state,
      updatedAt: computer.updatedAt,
      ...heldByNobodyElse({ ownerId: lease.runId, fence: lease.fence }),
    },
    select: { id: true },
  });
  if (!eligible) throw new ComputerBusyError();
  return lease;
}

/** Without a database-backed signal, the longest a waiting run goes between looks. */
const UNSIGNALLED_COMPUTER_WAIT_MAX_MS = 5_000;
/** The signal wakes a waiting run; this slow look is the backup, such as for an expired lease. */
const SIGNALLED_COMPUTER_WAIT_MAX_MS = 30_000;

/** Wait only for this bot's computer; model and connector work never acquires this lease. */
export async function waitForRunComputerLease(
  prisma: PrismaClient,
  input: { computerId: string; botId: string; runId: string; workerId: string; runFence: number },
  signal: AbortSignal,
  realtime?: RealtimeFanout,
): Promise<ComputerExecutionLease | null> {
  const wake = new WakeLatch();
  // A release wakes every waiter at once and only one can win, so the rest start their
  // backoff over: the winner may yield the computer rather than take it.
  let looksSinceWake = 0;
  const unsubscribe = await realtime?.subscribe(computerLeaseTopic(input.computerId), () => {
    looksSinceWake = 0;
    wake.wake();
  });
  const maxWaitMs = realtime?.describe().capabilities.distributed
    ? SIGNALLED_COMPUTER_WAIT_MAX_MS
    : UNSIGNALLED_COMPUTER_WAIT_MAX_MS;
  const nextWaitMs = () => Math.min(250 * 2 ** Math.min(looksSinceWake++, 7), maxWaitMs);
  try {
    return await waitForComputerLease(prisma, input, signal, { wake, nextWaitMs });
  } finally {
    if (unsubscribe) await bestEffort("stop watching computer lease", unsubscribe());
  }
}

async function waitForComputerLease(
  prisma: PrismaClient,
  input: { computerId: string; botId: string; runId: string; workerId: string; runFence: number },
  signal: AbortSignal,
  options: { wake: WakeLatch; nextWaitMs: () => number },
): Promise<ComputerExecutionLease | null> {
  let marked = false;
  const outcome = await pollUntil(
    async () => {
      signal.throwIfAborted();
      try {
        // A person's run marks its wait, which the bot's background runs yield to.
        if (!marked) {
          await prisma.run.updateMany({
            where: {
              id: input.runId,
              trigger: { in: [...PERSON_RUN_TRIGGERS] },
              status: "running",
              leaseOwner: input.workerId,
              leaseFence: input.runFence,
            },
            data: { computerUseStartedAt: new Date() },
          });
          marked = true;
        }
        const [bot, served] = await Promise.all([
          prisma.bot.findUnique({
            where: { id: input.botId },
            select: { computerSwitching: true },
          }),
          prisma.computer.count({
            where: { id: input.computerId, AND: [computerServesBot(input.botId)] },
          }),
        ]);
        if (!bot || served === 0) return { changed: true as const };
        if (bot.computerSwitching) return undefined;
        const lease = await acquireComputerExecutionLease(prisma, input);
        return lease ?? (await acquireDedicatedScreenLeaseFence(prisma, input));
      } catch (error) {
        if (!(error instanceof ComputerBusyError) && !isRetryableError(error)) throw error;
        return undefined;
      }
    },
    {
      intervalMs: options.nextWaitMs,
      timeoutMs: Number.POSITIVE_INFINITY,
      signal,
      wake: options.wake,
      waitingFor: "the bot's computer",
    },
  );
  if (outcome && "changed" in outcome)
    throw new Error("The bot's computer changed; start the task again.");
  return outcome;
}

export async function renewComputerExecutionLease(
  prisma: PrismaClient,
  lease: ComputerExecutionLease | null,
): Promise<boolean> {
  if (!lease) return true;
  const now = new Date();
  const renewed = await prisma.computerExecutionLease.updateMany({
    where: {
      computerId: lease.computerId,
      botId: lease.botId,
      runId: lease.runId,
      fence: lease.fence,
      expiresAt: { gt: now },
    },
    data: { expiresAt: new Date(now.getTime() + EXECUTION_LEASE_MS) },
  });
  return renewed.count === 1;
}

export async function holdComputerExecutionLeaseForTakeover(
  prisma: PrismaClient,
  lease: ComputerExecutionLease | null,
): Promise<boolean> {
  if (!lease) return true;
  const now = new Date();
  const held = await prisma.computerExecutionLease.updateMany({
    where: {
      computerId: lease.computerId,
      botId: lease.botId,
      runId: lease.runId,
      fence: lease.fence,
      expiresAt: { gt: now },
    },
    data: { expiresAt: new Date(now.getTime() + 24 * 60 * 60_000) },
  });
  return held.count === 1;
}

export async function releaseComputerExecutionLease(
  prisma: PrismaClient,
  lease: ComputerExecutionLease | null,
): Promise<void> {
  if (!lease) return;
  // Keep the row as an expired tombstone so the next run for this bot increments
  // its fence. Deleting it resets the fence to 1, which lets a still-open screen
  // session from the previous run reject the new run as stale.
  await expireComputerExecutionLeases(prisma, {
    computerId: lease.computerId,
    botId: lease.botId,
    runId: lease.runId,
    fence: lease.fence,
  });
}

const SUSPEND_WAIT_MS = 500;

/**
 * The row once a live suspend has finished or turned back, or null when its claim is abandoned
 * first. Writes that leave the claim in place, such as recording a save's revision or renewing
 * control, also move updatedAt, so only a state change ends the wait.
 */
export async function waitForSuspendToSettle(
  prisma: PrismaClient,
  suspending: { id: string; updatedAt: Date },
  context: AdapterContext,
) {
  return pollUntil(
    async () => {
      const current = await prisma.computer.findUniqueOrThrow({ where: { id: suspending.id } });
      return current.state === "suspending" ? undefined : current;
    },
    {
      intervalMs: SUSPEND_WAIT_MS,
      timeoutMs: suspending.updatedAt.getTime() + BOOT_CLAIM_STALE_MS - Date.now(),
      signal: context.signal,
      onTimeout: () => null,
    },
  );
}

export async function withBootClaimRenewal<T>(
  renew: () => Promise<boolean>,
  claimUpdatedAt: () => Date,
  signal: AbortSignal,
  onLost: () => Error,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (Date.now() - claimUpdatedAt().getTime() > BOOT_CLAIM_STALE_MS / 2 && !(await renew()))
    throw onLost();
  const finished = new AbortController();
  const lost = new AbortController();
  const renewing = keepBootClaim(renew, finished.signal, lost);
  let result: T;
  try {
    result = await work(anySignal([signal, lost.signal]));
  } finally {
    finished.abort();
    await renewing;
  }
  lost.signal.throwIfAborted();
  return result;
}

export async function keepBootClaim(
  renew: () => Promise<boolean>,
  finished: AbortSignal,
  lost: AbortController,
) {
  try {
    while (!finished.aborted) {
      await abortableDelay(BOOT_CLAIM_STALE_MS / 5, finished);
      if (finished.aborted) return;
      // A stalled database must not leave provider calls running on an expired stamp.
      const expire = () => lost.abort(new ComputerBusyError());
      const timer = setTimeout(expire, BOOT_CLAIM_STALE_MS / 4);
      try {
        if (!(await renew())) expire();
      } finally {
        clearTimeout(timer);
      }
      if (lost.signal.aborted) return;
    }
  } catch (error) {
    lost.abort(error);
  }
}

export function exportClaim(providerRef: string, start: Date): ExportClaim {
  return { state: "suspending", providerRef, updatedAt: suspensionWindow(start) };
}

/** Waiting runs give up after BOOT_CLAIM_STALE_MS; most saves finish within this grace. */
const SAVE_YIELD_GRACE_MS = 30_000;
const SAVE_WAITER_LOOK_MS = 5_000;

/** Aborts `yielding` once another run has waited out the grace for the computer being saved. */
async function yieldToWaitingRun(
  prisma: PrismaClient,
  computerId: string,
  own: { ownerId: string; fence: number } | null | undefined,
  finished: AbortSignal,
  yielding: AbortController,
) {
  let waitingSince: number | undefined;
  while (!finished.aborted) {
    await abortableDelay(SAVE_WAITER_LOOK_MS, finished);
    if (finished.aborted) return;
    const waiting = await bestEffort(
      "look for a run waiting on a computer save",
      prisma.computerExecutionLease.findFirst({
        where: {
          computerId,
          expiresAt: { gt: new Date() },
          ...(own ? { NOT: { runId: own.ownerId, fence: own.fence } } : {}),
        },
        select: { id: true },
      }),
    );
    if (finished.aborted) return;
    waitingSince = waiting ? (waitingSince ?? Date.now()) : undefined;
    if (waitingSince === undefined || Date.now() - waitingSince < SAVE_YIELD_GRACE_MS) continue;
    getLogger().info("computer.checkpoint_yielded", { "computer.id": computerId });
    yielding.abort(new ComputerBusyError());
  }
}

/**
 * A completed run no longer renews its lease. Keep the export fenced independently, but give the
 * computer up to a run that needs it: the files stay on it for the next save.
 */
export function keepExportClaim(
  { prisma, home }: { prisma: PrismaClient; home: AgentHomeStore },
  id: string,
  claim: ExportClaim,
  context: Pick<AdapterContext, "signal" | "screenLeaseId">,
) {
  const finished = new AbortController();
  const lost = new AbortController();
  const yielding = new AbortController();
  const storing = new AbortController();
  const own = context.screenLeaseId ? parseScreenLeaseId(context.screenLeaseId) : undefined;
  const watching = yieldToWaitingRun(
    prisma,
    id,
    own,
    anySignal([finished.signal, yielding.signal, storing.signal]),
    yielding,
  );
  const renewing = keepBootClaim(
    async () => {
      const updatedAt = new Date();
      if (isAbandonedLifecycleClaim(claim.updatedAt.gte)) return false;
      const renewed = await prisma.computer.updateMany({
        where: { id, ...claim },
        data: { updatedAt },
      });
      if (renewed.count !== 1) return false;
      // Publication and release must match the renewed window, never a replacement claim.
      claim.updatedAt = suspensionWindow(updatedAt);
      return !isAbandonedLifecycleClaim(updatedAt);
    },
    finished.signal,
    lost,
  );
  return {
    record: {
      claim,
      // Object storage publishes a save in one step. Other stores replace files one by one, so
      // stopping there would leave a mix of old and new files.
      onExported: () => {
        if (home.describe?.().id !== "object-storage") storing.abort();
      },
    },
    signal: anySignal([context.signal, lost.signal, yielding.signal]),
    yielded: () => yielding.signal.aborted && !context.signal.aborted && !lost.signal.aborted,
    async stop() {
      finished.abort();
      await Promise.all([renewing, watching]);
      lost.signal.throwIfAborted();
    },
  };
}

export function liveComputerExecutionLeases(prisma: PrismaClient, computerId: string, now: Date) {
  return prisma.computerExecutionLease.findMany({
    where: { computerId, expiresAt: { gt: now } },
    select: { runId: true, fence: true },
  });
}

/**
 * A live execution lease means a run is using the computer, except the one a run waiting for
 * takeover keeps for up to a day so no other bot takes its screen. Once the idle check has
 * found that the waiting run no longer holds the computer, that lease must not hold it either.
 * The fence lets a run that resumes in the meantime block the claim again.
 */
export async function noBlockingExecutionLease(
  prisma: PrismaClient,
  computerId: string,
  now: Date,
) {
  const leases = await liveComputerExecutionLeases(prisma, computerId, now);
  const waiting =
    leases.length === 0
      ? []
      : await prisma.run.findMany({
          where: { id: { in: leases.map((lease) => lease.runId) }, status: "waiting_takeover" },
          select: { id: true },
        });
  const heldForTakeover = leases.filter((lease) => waiting.some((run) => run.id === lease.runId));
  return {
    none: {
      expiresAt: { gt: now },
      ...(heldForTakeover.length > 0 ? { NOT: heldForTakeover } : {}),
    },
  };
}

/** Provider callbacks and renewals fence on the same boot stamp. A failed write
 * must still let the next writer check its claim. */
export function bootClaimWrites() {
  let bootClaimWrite = Promise.resolve();
  return <T>(write: () => Promise<T>): Promise<T> => {
    const next = bootClaimWrite.then(write, write);
    bootClaimWrite = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}
