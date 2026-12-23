import type {
  BackgroundJob,
  BackgroundJobAttempt,
  BackgroundJobExecution,
  BackgroundJobHandlers,
  JobPublisher,
  JobQueueOrder,
  JobTransaction,
  JobWorkerHost,
  QueuedAhead,
} from "@rakazo/adapter-kit";
import { dispatchBackgroundJob, jobDeferral, RetryJobLaterError } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { runCorrelatedJob, unwrapJobPayload, wrapJobPayload } from "@rakazo/logging";
import { cancelGraphileJob, enqueueGraphileJob } from "./graphile-job.js";
import type { OrderedJob } from "./named-queue-order.js";
import { headFollowers, isFollowerPayload, queuedAhead } from "./named-queue-order.js";

/**
 * Job payloads carry only ids. Dispatch starts as system rather than inheriting
 * whichever request enqueued the job (the in-memory queue's timers would otherwise
 * keep its tenant); each handler then narrows to the tenant of the row it acts for
 * (see createBackgroundJobHandlers).
 */
export function dispatchJob(
  handlers: Partial<BackgroundJobHandlers>,
  name: string,
  payload: unknown,
  execution?: BackgroundJobExecution,
  attempt?: BackgroundJobAttempt,
) {
  return runAsSystem(`background job ${name}`, () =>
    dispatchBackgroundJob(handlers, name, payload, execution, attempt),
  );
}

const LAST_ATTEMPT = { number: 1, max: 1 } as const;

/** Graphile's default when a job sets no cap. */
const DEFAULT_JOB_MAX_ATTEMPTS = 25;

interface QueuedJob {
  name: BackgroundJob["name"];
  payload: unknown;
  availableAt?: Date;
  replaceKey?: string;
  queueName?: string;
  /** Its place in the queue, kept when it is replaced, as Graphile keeps a job's id. */
  place: number;
  ended?: boolean;
  prismaCleanup?: boolean;
  attempts: number;
  maxAttempts: number;
}

function toQueuedJob(job: BackgroundJob): QueuedJob {
  return {
    name: job.name,
    payload: wrapJobPayload(job.payload),
    availableAt: job.availableAt,
    replaceKey: job.replaceKey,
    queueName: job.queueName,
    place: 0,
    attempts: 0,
    maxAttempts: job.maxAttempts ?? DEFAULT_JOB_MAX_ATTEMPTS,
  };
}

// Store the queue's own retry state together with the wrapped payload, never process-local fields.
function cleanupSnapshot({ payload, attempts, maxAttempts, availableAt }: QueuedJob) {
  return { payload, attempts, maxAttempts, availableAt: availableAt?.toISOString() };
}

function isCleanupKey(key: string) {
  return key.startsWith("cli.profile.cleanup:") || key.startsWith("cli.owner.cleanup:");
}

function byDueTime(a: QueuedJob, b: QueuedJob, now: number): number {
  return (a.availableAt?.getTime() ?? now) - (b.availableAt?.getTime() ?? now) || a.place - b.place;
}

export class InMemoryJobQueue implements JobPublisher, JobQueueOrder, JobWorkerHost {
  private handlers: BackgroundJobHandlers | undefined;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly scheduled = new Map<ReturnType<typeof setTimeout>, QueuedJob>();
  private readonly keyed = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly active = new Set<Promise<void>>();
  private readonly running = new Map<QueuedJob, number>();
  private places = 0;
  private readonly failures = new Map<BackgroundJob["name"], number>();
  private readonly closingJobs: QueuedJob[] = [];
  private draining: Promise<void> | undefined;
  private closed = false;
  private stopped = false;
  private closing = false;
  private acceptingClosingJobs = false;
  private closeRequested = false;

  private graphile = false;
  private cleanupTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly prisma?: PrismaClient) {}

  async enqueue(job: BackgroundJob): Promise<void> {
    await this.queue(job, this.prisma);
  }

  private async queue(job: BackgroundJob, tx?: JobTransaction): Promise<void> {
    const stored = toQueuedJob(job);
    if (this.closed) throw new Error("Background job publisher is closed");
    if (this.stopped) throw new Error("Background job publisher is stopped");
    if (tx && job.name === "cli.profile.cleanup") {
      if (this.graphile) {
        stored.availableAt ??= new Date();
        await enqueueGraphileJob(tx, { ...job, availableAt: stored.availableAt }, stored.payload);
      } else {
        stored.prismaCleanup = true;
        await tx.$executeRawUnsafe(
          `INSERT INTO cli_profile_cleanups (key, job) VALUES ($1, $2::jsonb)
           ON CONFLICT (key) DO UPDATE SET job = EXCLUDED.job`,
          job.replaceKey,
          JSON.stringify(cleanupSnapshot(stored)),
        );
      }
    }
    const existing = this.existingJob(stored.replaceKey);
    if (job.keepExisting) {
      const pending = existing && existing.attempts < existing.maxAttempts;
      if (job.name === "routine.wakeup") {
        const matches = (candidate: QueuedJob) => {
          if (candidate.replaceKey !== job.replaceKey || candidate.name !== job.name) return false;
          const { payload } = unwrapJobPayload(candidate.payload);
          return (
            payload &&
            typeof payload === "object" &&
            "scheduledFor" in payload &&
            payload.scheduledFor === job.payload.scheduledFor
          );
        };
        // Dispatch removes the keyed timer before the routine advances its schedule.
        if (pending && matches(existing)) return;
        for (const [running, startedAt] of this.running) {
          if (job.replaceLockedBefore && startedAt <= job.replaceLockedBefore.getTime()) continue;
          if (matches(running)) return;
        }
      } else if (pending) return;
    }
    if (!existing) this.places += 1;
    stored.place = existing?.place ?? this.places;
    if (this.closing) {
      this.enqueueWhileClosing(stored);
      return;
    }
    // Keep replacement in one turn so another enqueue cannot leave an untracked timer.
    if (stored.replaceKey) this.removePending(stored.replaceKey);
    this.schedule(stored);
  }

  private schedule(stored: QueuedJob): void {
    const delay = stored.availableAt ? Math.max(0, stored.availableAt.getTime() - Date.now()) : 0;
    // Node turns delays beyond its signed 32-bit limit into one millisecond.
    const timer = setTimeout(
      () => {
        if (
          stored.queueName !== undefined &&
          this.handlers &&
          (!stored.availableAt || stored.availableAt.getTime() <= Date.now())
        ) {
          this.dispatchDue(this.handlers, stored.queueName);
          return;
        }
        this.timers.delete(timer);
        this.scheduled.delete(timer);
        if (stored.replaceKey && this.keyed.get(stored.replaceKey) === timer) {
          this.keyed.delete(stored.replaceKey);
        }
        if (stored.availableAt && stored.availableAt.getTime() > Date.now()) {
          this.schedule(stored);
          return;
        }
        const handlers = this.handlers;
        if (!handlers) return;
        void this.dispatch(handlers, stored);
      },
      Math.min(delay, 2_147_483_647),
    );
    this.timers.add(timer);
    this.scheduled.set(timer, stored);
    if (stored.replaceKey) this.keyed.set(stored.replaceKey, timer);
  }

  // Only the backup commits with the caller. A timer firing after rollback
  // cannot claim the missing row.
  async enqueueIn(tx: JobTransaction, job: BackgroundJob): Promise<void> {
    await this.queue(job, this.prisma ? tx : undefined);
  }

  async enqueueManyIn(tx: JobTransaction, jobs: readonly BackgroundJob[]): Promise<void> {
    for (const job of jobs) await this.enqueueIn(tx, job);
  }

  private async cancelBackup(tx: JobTransaction, key: string) {
    if (!isCleanupKey(key)) return;
    if (this.graphile) await cancelGraphileJob(tx, key);
    await tx.$executeRawUnsafe("DELETE FROM cli_profile_cleanups WHERE key = $1", key);
  }

  /**
   * The timer stays and runs when due, finding nothing to do after a commit. A
   * rollback never loses a backup still needed. Marked ended, it holds its named queue back no more.
   */
  async cancelIn(tx: JobTransaction, replaceKey: string): Promise<void> {
    if (this.prisma) await this.cancelBackup(tx, replaceKey);
    const job = this.existingJob(replaceKey);
    if (job) job.ended = true;
  }

  async cancel(replaceKey: string): Promise<void> {
    if (this.prisma) await this.cancelBackup(this.prisma, replaceKey);
    this.removePending(replaceKey);
  }

  private removePending(replaceKey: string): void {
    const closing = this.closingJobs.findIndex((job) => job.replaceKey === replaceKey);
    if (closing >= 0) this.closingJobs.splice(closing, 1);
    const timer = this.keyed.get(replaceKey);
    if (!timer) return;
    clearTimeout(timer);
    this.keyed.delete(replaceKey);
    this.timers.delete(timer);
    this.scheduled.delete(timer);
  }

  /** Like Graphile's: jobs scheduled, waiting out a shutdown or running count; a running one is due now. */
  async pendingUntil(queueName: string, exceptKey?: string): Promise<QueuedAhead> {
    return queuedAhead(this.ordered(queueName), exceptKey);
  }

  /** Single-process and synchronous in memory, so no queue-order lock is needed. */
  async lockQueueIn(_tx: JobTransaction, _queueName: string): Promise<void> {}

  /** Like Graphile's, though not transactional: the followers move as soon as this is called. */
  async releaseFollowersIn(_tx: JobTransaction, queueName: string, exceptKey?: string) {
    const head = headFollowers(this.ordered(queueName), exceptKey);
    for (const [place, { timer, job, dueAt }] of head.entries()) {
      if (!timer) continue;
      clearTimeout(timer);
      this.timers.delete(timer);
      this.scheduled.delete(timer);
      if (job.replaceKey) this.keyed.delete(job.replaceKey);
      this.schedule({ ...job, availableAt: new Date(Math.min(dueAt, Date.now() + place)) });
    }
  }

  /** The queue's unfinished jobs, in the shape the queue-order rules read. */
  private ordered(queueName: string) {
    const now = Date.now();
    const of = (job: QueuedJob, running: boolean, timer?: ReturnType<typeof setTimeout>) => {
      const follower = isFollowerPayload(unwrapJobPayload(job.payload).payload);
      const dueAt = running ? now : (job.availableAt?.getTime() ?? now);
      return { job, timer, key: job.replaceKey, place: job.place, dueAt, running, follower };
    };
    return [
      ...[...this.scheduled].map(([timer, job]) => of(job, false, timer)),
      ...this.closingJobs.map((job) => of(job, false)),
      ...[...this.running.keys()].map((job) => of(job, true)),
    ].filter(
      ({ job }) => job.queueName === queueName && !job.ended && job.attempts < job.maxAttempts,
    ) satisfies OrderedJob[];
  }

  /** Attempts and schedule for a keyed job that is still queued. */
  keyedJob(
    replaceKey: string,
  ): { attempts: number; maxAttempts: number; availableAt?: Date } | undefined {
    const job = this.existingJob(replaceKey);
    if (!job) return undefined;
    return {
      attempts: job.attempts,
      maxAttempts: job.maxAttempts,
      availableAt: job.availableAt ? new Date(job.availableAt.getTime()) : undefined,
    };
  }

  /** Count one failed attempt on a keyed job that is still queued. */
  recordFailedAttempt(replaceKey: string): void {
    const job = this.existingJob(replaceKey);
    if (!job) throw new Error("No keyed background job");
    job.attempts += 1;
  }

  private existingJob(replaceKey: string | undefined): QueuedJob | undefined {
    if (!replaceKey) return undefined;
    const timer = this.keyed.get(replaceKey);
    const scheduled = timer ? this.scheduled.get(timer) : undefined;
    if (scheduled) return scheduled;
    return this.closingJobs.find((queued) => queued.replaceKey === replaceKey);
  }

  async start(handlers: BackgroundJobHandlers): Promise<void> {
    this.handlers = handlers;
    this.stopped = false;
    // A retired profile may have no other reference left after a restart.
    if (!this.prisma) return;
    // Keep recovering Prisma-only backups even after the worker schema is installed.
    const [worker] = await this.prisma.$queryRaw<Array<{ installed: boolean }>>`
      SELECT to_regclass('graphile_worker._private_jobs') IS NOT NULL AS installed`;
    this.graphile = worker?.installed ?? false;
    await this.recoverCleanups();
    this.watchCleanups();
  }

  // A peer may exit after committing retirement but before its local timer fires.
  private watchCleanups() {
    if (!this.handlers || this.closing) return;
    const timer = setTimeout(async () => {
      try {
        await this.recoverCleanups(timer);
      } catch {
        const name = "cli.profile.cleanup";
        this.failures.set(name, (this.failures.get(name) ?? 0) + 1);
      }
      if (this.cleanupTimer === timer) this.watchCleanups();
    }, 60_000);
    this.cleanupTimer = timer;
    timer.unref();
  }

  private async recoverCleanups(timer?: ReturnType<typeof setTimeout>) {
    if (!this.prisma) return;
    type Backup = {
      key: string;
      payload: unknown;
      run_at: Date;
      attempts: number;
      max_attempts: number;
    };
    const pending = this.graphile
      ? await this.prisma.$queryRaw<Backup[]>`
      SELECT j.key, j.payload, j.run_at, j.attempts, j.max_attempts FROM graphile_worker._private_jobs j
      JOIN graphile_worker._private_tasks t ON t.id = j.task_id
      WHERE t.identifier = 'cli.profile.cleanup' AND j.key IS NOT NULL AND j.locked_at IS NULL
        AND j.attempts < j.max_attempts`
      : [];
    const local = await this.prisma.$queryRaw<
      Array<{ key: string; job: ReturnType<typeof cleanupSnapshot> }>
    >`
      SELECT key, job FROM cli_profile_cleanups`;
    if (!this.handlers || this.closing || timer !== this.cleanupTimer) return;
    // At startup restore all deadlines. On a live replica let the original
    // timer run first and only pick up overdue backups.
    const running = new Set([...this.running.keys()].map((job) => job.replaceKey));
    const recover = (key: string, due?: Date) =>
      isCleanupKey(key) &&
      !running.has(key) &&
      !this.existingJob(key) &&
      (!timer || !due || due.getTime() <= Date.now() - 60_000);
    for (const { key, payload, run_at, attempts, max_attempts } of pending) {
      if (!recover(key, run_at)) continue;
      this.schedule({
        name: "cli.profile.cleanup",
        payload,
        replaceKey: key,
        availableAt: run_at,
        attempts,
        maxAttempts: max_attempts,
        place: ++this.places,
      });
    }
    for (const { key, job } of local) {
      const availableAt = job.availableAt ? new Date(job.availableAt) : undefined;
      if (job.attempts >= job.maxAttempts || !recover(key, availableAt)) continue;
      this.schedule({
        name: "cli.profile.cleanup",
        replaceKey: key,
        prismaCleanup: true,
        place: ++this.places,
        payload: job.payload,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts,
        availableAt,
      });
    }
  }

  async stop(): Promise<void> {
    await this.drain();
  }

  /** Wait for due work and its immediate descendants without closing the queue. */
  async awaitIdle(): Promise<void> {
    for (;;) {
      const handlers = this.handlers;
      if (!handlers) return;
      this.dispatchDue(handlers);
      if (this.active.size === 0) return;
      await Promise.all([...this.active]);
    }
  }

  private busy(job: QueuedJob): boolean {
    return (
      job.queueName !== undefined &&
      [...this.running.keys()].some((running) => running.queueName === job.queueName)
    );
  }

  private dispatchDue(handlers: BackgroundJobHandlers, queueName?: string): void {
    const now = Date.now();
    for (const [timer, job] of [...this.scheduled].sort(([, a], [, b]) => byDueTime(a, b, now))) {
      if (!this.scheduled.has(timer)) continue;
      if (this.busy(job) || (queueName !== undefined && job.queueName !== queueName)) continue;
      if (job.availableAt && job.availableAt.getTime() > Date.now()) continue;
      clearTimeout(timer);
      this.timers.delete(timer);
      this.scheduled.delete(timer);
      if (job.replaceKey && this.keyed.get(job.replaceKey) === timer) {
        this.keyed.delete(job.replaceKey);
      }
      void this.dispatch(handlers, job);
    }
  }

  /** Payloads and error text remain private; verification can inspect failed job kinds. */
  failureCounts(): Array<{ name: BackgroundJob["name"]; count: number }> {
    return [...this.failures].map(([name, count]) => ({ name, count }));
  }

  // Move the deadline atomically to lease this exact attempt. A crashed replica
  // leaves a recoverable deadline, and a late handler cannot settle a newer lease.
  private async moveCleanup(job: QueuedJob, next: QueuedJob) {
    if (!this.prisma) return false;
    if (job.prismaCleanup)
      return this.prisma.$executeRaw`
        UPDATE cli_profile_cleanups SET job = ${JSON.stringify(cleanupSnapshot(next))}::jsonb
        WHERE key = ${job.replaceKey} AND job = ${JSON.stringify(cleanupSnapshot(job))}::jsonb`;
    return this.prisma.$executeRaw`
      UPDATE graphile_worker._private_jobs
      SET attempts = ${next.attempts}, run_at = ${next.availableAt?.toISOString()}::timestamptz
      WHERE key = ${job.replaceKey} AND locked_at IS NULL
        AND payload::jsonb = ${JSON.stringify(job.payload)}::jsonb
        AND attempts = ${job.attempts}
        AND date_trunc('milliseconds', run_at) = ${job.availableAt?.toISOString()}::timestamptz`;
  }

  private dispatch(handlers: BackgroundJobHandlers, job: QueuedJob): Promise<void> {
    if (job.attempts >= job.maxAttempts) return Promise.resolve();
    this.running.set(job, Date.now());
    const unpacked = unwrapJobPayload(job.payload);
    let lease: QueuedJob | undefined;
    const active = runCorrelatedJob({
      name: job.name,
      payload: unpacked.payload,
      correlation: unpacked.correlation,
      deferral: jobDeferral,
      // Handlers normally get one attempt. A held job hasn't used it yet.
      run: async () => {
        if (this.prisma && job.name === "cli.profile.cleanup" && job.replaceKey) {
          lease = { ...job, availableAt: new Date(Date.now() + 300_000) };
          if (!(await this.moveCleanup(job, lease))) return;
        }
        await dispatchJob(handlers, job.name, unpacked.payload, undefined, LAST_ATTEMPT);
        if (this.prisma && lease) {
          if (job.prismaCleanup)
            await this.prisma.$executeRaw`
            DELETE FROM cli_profile_cleanups WHERE key = ${job.replaceKey}
              AND job = ${JSON.stringify(cleanupSnapshot(lease))}::jsonb`;
          else
            await this.prisma.$executeRaw`
            DELETE FROM graphile_worker._private_jobs
            WHERE key = ${job.replaceKey} AND locked_at IS NULL
              AND payload::jsonb = ${JSON.stringify(job.payload)}::jsonb
              AND attempts = ${lease.attempts} AND run_at = ${lease.availableAt?.toISOString()}::timestamptz`;
        }
      },
    })
      .catch(async (error: unknown) => {
        if (!(error instanceof RetryJobLaterError)) throw error;
        const availableAt = new Date(Date.now() + error.delayMs);
        if (!error.held) job.attempts++;
        if (job.name === "cli.profile.cleanup") {
          if (lease && !(await this.moveCleanup(lease, { ...job, availableAt }))) return;
          if (job.attempts >= job.maxAttempts) throw error;
        } else if (!error.held) throw error;
        // Keep its queue position, but never displace a newer job or restart a closing queue.
        if (!this.closing && !this.existingJob(job.replaceKey))
          this.schedule({ ...job, availableAt });
      })
      .catch(() => {
        this.failures.set(job.name, (this.failures.get(job.name) ?? 0) + 1);
      });
    this.active.add(active);
    void active.finally(() => {
      this.active.delete(active);
      this.running.delete(job);
      if (!this.closing && job.queueName !== undefined) this.dispatchDue(handlers, job.queueName);
    });
    return active;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closeRequested = true;
    await this.drain();
  }

  private enqueueWhileClosing(job: QueuedJob): void {
    if (job.replaceKey) {
      const existing = this.closingJobs.findIndex((queued) => queued.replaceKey === job.replaceKey);
      if (existing >= 0) this.closingJobs.splice(existing, 1);
    }
    if (job.availableAt && job.availableAt.getTime() > Date.now()) {
      // Delayed in-memory jobs are intentionally discarded on shutdown; durable
      // schedulers reconcile them after restart. Never run them early.
      return;
    }
    if (!this.acceptingClosingJobs) throw new Error("Background job publisher is closing");
    this.closingJobs.push(job);
  }

  private async drain(): Promise<void> {
    if (this.draining) return this.draining;
    const draining = this.performDrain();
    this.draining = draining;
    try {
      await draining;
    } finally {
      if (this.draining === draining) this.draining = undefined;
    }
  }

  private async performDrain(): Promise<void> {
    this.closing = true;
    clearTimeout(this.cleanupTimer);
    this.cleanupTimer = undefined;
    this.acceptingClosingJobs = true;
    for (const timer of this.timers) {
      clearTimeout(timer);
      const job = this.scheduled.get(timer);
      if (job) this.enqueueWhileClosing(job);
    }
    this.timers.clear();
    this.scheduled.clear();
    this.keyed.clear();
    await Promise.all(this.active);
    this.acceptingClosingJobs = false;
    const handlers = this.handlers;
    const now = Date.now();
    const closingJobs = this.closingJobs.sort((a, b) => byDueTime(a, b, now));
    if (!handlers && closingJobs.length > 0) {
      throw new Error("Background job publisher is closing");
    }
    if (handlers) {
      while (closingJobs.length) {
        for (const job of [...closingJobs]) {
          const index = closingJobs.indexOf(job);
          if (index < 0 || this.busy(job)) continue;
          closingJobs.splice(index, 1);
          void this.dispatch(handlers, job);
        }
        if (this.active.size) await Promise.race(this.active);
      }
    }
    await Promise.all(this.active);
    this.handlers = undefined;
    this.closed = this.closeRequested;
    this.stopped = !this.closeRequested;
    this.closing = false;
  }
}
