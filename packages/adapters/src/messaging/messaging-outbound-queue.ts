import { setTimeout as sleep } from "node:timers/promises";
import type {
  AdapterContext,
  ArtifactStore,
  BackgroundJobAttempt,
  JobPublisher,
  MessagingOutboundAttachment,
  MessagingSurface,
} from "@rakazo/adapter-kit";
import { messagingSendJob, messagingSendJobKey, RetryJobLaterError } from "@rakazo/adapter-kit";
import type { DatabaseOutage, Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  accountDeactivated,
  crossSpaceCommunicationAllowed,
  databaseCapacityBackoffMs,
  databaseOutage,
  isDatabaseUnavailable,
  runAsSystem,
  spacePaused,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { isLinkedChat } from "../threads/linked-chat-thread.js";
import { MessagingSendError, providerOfThreadId } from "./chat-sdk-surface.js";
import {
  applyMessagingOutboundStatus,
  lockDeliveryHandle,
  peekEarlyDeliveryReceipt,
  pruneStaleDeliveryReceipts,
} from "./messaging-delivery-status.js";

/**
 * Margin under vendor consecutive-outbound caps (sendblue enforces one hard):
 * past this many DMs without a reply from the owner, rows stay pending until
 * the next inbound resets the counter.
 */
export const MESSAGING_DM_OUTBOUND_CAP = 140;

/**
 * How long one send may take, file upload included. Providers that take the abort signal stop
 * there; the vendor clients Rakazo configures (Slack, Sendblue) already give up well before it.
 */
export const MESSAGING_SEND_TIMEOUT_MS = 60_000;

/**
 * When a claimed send counts as dead and its backup job may send the message again: strictly
 * longer than the timeout, and the same window the previous release gives its own claims. The
 * sender waits for a provider call it cannot abort until just before it, and records a call that
 * lands later still against its own claim, so only a crash, or a call that lands after its
 * backup job took over, can lead to a second post.
 */
export const MESSAGING_SEND_STALE_MS = 2 * MESSAGING_SEND_TIMEOUT_MS;
const STALE_MARGIN_MS = 10_000;

/** When a recorded message's backup job is due: once its send's claim would be stale. */
export const MESSAGING_SEND_BACKUP_MS = MESSAGING_SEND_STALE_MS + 30_000;

/**
 * A claimed row: marked sent before its handle is known, as the previous release marks its own,
 * so either release sees the other's sends in flight. A finished send always gets a handle (an
 * empty one when the provider gives none). This release also sets `claimedAt` until the send
 * settles, which tells its claims apart from the previous release's.
 */
const IN_FLIGHT = { status: "sent", providerHandle: null } as const;

/** How soon a message held behind the sendblue cap checks again, should no reply arrive. */
const DM_CAP_RECHECK_MS = 15 * 60_000;

/** A message still unsent this long after its last change has lost its backup job. */
const STALLED_OUTBOUND_MS = 5 * 60_000;
const SWEEP_BATCH = 100;

/** Statuses of a message waiting for a send. */
const WAITING = ["pending", "retry"];

/**
 * The send order every sender agrees on: rows carry explicit per-part createdAt values, and id
 * breaks the ties that remain so two senders never order one conversation's rows differently.
 */
const SEND_ORDER: Prisma.MessagingOutboundOrderByWithRelationInput[] = [
  { createdAt: "asc" },
  { id: "asc" },
];

/** One conversation's queue: a person's direct messages, or one provider thread. */
export type OutboundLane = { identityId: string } | { identityId: null; threadId: string };

export type OutboundRow = Omit<Prisma.MessagingOutboundCreateManyInput, "createdAt">;

type LaneRow = {
  id: string;
  idempotencyKey: string;
  kind: string;
  identityId: string | null;
  threadId: string | null;
  body: string;
  status: string;
  providerHandle: string | null;
  sourceMessageId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

const LANE_ROW = {
  id: true,
  idempotencyKey: true,
  kind: true,
  identityId: true,
  threadId: true,
  body: true,
  status: true,
  providerHandle: true,
  sourceMessageId: true,
  createdAt: true,
  updatedAt: true,
} as const;

export interface MessagingDeliveryDeps {
  prisma: PrismaClient;
  messaging: MessagingSurface;
  events: Pick<ThreadEvents, "sendUserMessage" | "notify">;
  jobs: Pick<JobPublisher, "enqueue" | "enqueueIn" | "cancel" | "cancelIn">;
  artifacts: Pick<ArtifactStore, "get">;
  /** The process's database outage streak; defaults to the shared one. */
  outage?: DatabaseOutage;
  /** The web app's origin, so an ask sent to a chat app links to its bot's chat and a page to itself. */
  webOrigin?: string | undefined;
}

type IdentityRow = {
  id: string;
  provider: string;
  address: string;
  dmThreadId: string | null;
  lastInboundAt: Date | null;
  outboundSinceInbound: number;
  spaceId: string;
};

/** What became of one claimed row's send. */
type SendOutcome =
  | { kind: "sent"; handle: string; provider: string | null; transport?: string }
  | { kind: "failed" }
  /** Not sent and not failed: the conversation waits (sendblue cap or paused connection). */
  | { kind: "held" }
  /** The provider call is still running past its time; the backup job takes the row over. */
  | { kind: "unsettled" }
  | { kind: "error"; error: unknown; attachmentName: string | null };

/**
 * Every outgoing chat message, for 1:1 chats, groups and team chat alike: recorded with a
 * backup job in one transaction, sent straight away by the process that recorded it, and sent
 * by the backup job only when that process could not. A clean failure moves the job up to now,
 * or to the provider's retry-after, and the job's own retries carry on from there.
 */
export class MessagingOutboundQueue {
  private readonly outage: DatabaseOutage;

  constructor(protected readonly deps: MessagingDeliveryDeps) {
    this.outage = deps.outage ?? databaseOutage;
  }

  protected platformFor(provider: string) {
    return this.deps.messaging.platforms().find((platform) => platform.provider === provider);
  }

  protected async resolvePlatform(provider: string) {
    if (this.deps.messaging.describePlatform) {
      return await this.deps.messaging.describePlatform(provider);
    }
    const platforms =
      (await this.deps.messaging.resolvePlatforms?.()) ?? this.deps.messaging.platforms();
    return platforms.find((platform) => platform.provider === provider);
  }

  /** False when the provider suppresses unsolicited DMs (connection invites, bot-to-bot notices). */
  async allowsUnsolicitedDirect(provider: string): Promise<boolean> {
    return (await this.resolvePlatform(provider))?.capabilities.replyOnly !== true;
  }

  /**
   * Records rows for one conversation in the caller's transaction. Under the conversation's
   * lock every writer takes positions after the newest committed row, so two writers' rows
   * never interleave. `replace` restarts rows a previous cycle left under the same keys.
   * Returns the ids of the rows it added; `send` the conversation once the transaction commits.
   */
  async recordIn(
    tx: Prisma.TransactionClient,
    lane: OutboundLane,
    rows: OutboundRow[],
    options: { replace?: boolean } = {},
  ): Promise<string[]> {
    if (rows.length === 0) return [];
    const now = await lockLane(tx, lane);
    if (options.replace) {
      await tx.messagingOutbound.deleteMany({
        where: { idempotencyKey: { in: rows.map((row) => row.idempotencyKey) } },
      });
    }
    const latest = await tx.messagingOutbound.aggregate({
      _max: { createdAt: true },
      where: laneWhere(lane),
    });
    const base = Math.max(now.getTime(), (latest._max.createdAt?.getTime() ?? 0) + 1);
    const created = await tx.messagingOutbound.createManyAndReturn({
      data: rows.map((row, index) => ({ ...row, createdAt: new Date(base + index) })),
      skipDuplicates: true,
      select: { id: true },
    });
    const backupAt = new Date(Date.now() + MESSAGING_SEND_BACKUP_MS);
    for (const { id } of created) {
      await this.deps.jobs.enqueueIn(tx, messagingSendJob(id, backupAt));
    }
    return created.map(({ id }) => id);
  }

  /** Records rows in a transaction of their own and sends them. */
  async record(
    lane: OutboundLane,
    rows: OutboundRow[],
    options: { replace?: boolean } = {},
  ): Promise<void> {
    if (rows.length === 0) return;
    await this.deps.prisma.$transaction((tx) => this.recordIn(tx, lane, rows, options));
    await this.send([lane]);
  }

  /**
   * Sends what the conversations have queued, in order, from this process. Never throws and never
   * retries here: what this process cannot send stays with its backup job, and a database outage
   * is logged once for the process, not once per send.
   */
  async send(lanes: OutboundLane[]): Promise<void> {
    const unique = new Map(lanes.map((lane) => [laneKey(lane), lane]));
    await Promise.all(
      [...unique.values()].map((lane) =>
        runAsSystem("send recorded chat messages", async () => {
          // A paused Space's messages wait; their backup jobs send them once it resumes.
          if (!(await this.lanePaused(lane))) await this.drainLane(lane);
        }).then(
          () => this.outage.succeeded(),
          (error) => this.reportFailure("messaging outbound send error", error),
        ),
      ),
    );
  }

  private async lanePaused(lane: OutboundLane): Promise<boolean> {
    const owner =
      lane.identityId === null
        ? await this.deps.prisma.thread.findUnique({
            where: { id: lane.threadId },
            select: { spaceId: true },
          })
        : await this.deps.prisma.messagingIdentity.findUnique({
            where: { id: lane.identityId },
            select: { spaceId: true },
          });
    return Boolean(owner && (await spacePaused(this.deps.prisma, owner.spaceId)));
  }

  /** Logs a failure of the direct path, or counts it in the outage when the database is down. */
  reportFailure(message: string, error: unknown): void {
    if (!this.outage.failed(error, "messaging delivery")) getLogger().error(message, error);
  }

  /**
   * The backup job for one outgoing message. It runs only when the send that recorded the
   * message did not finish in time, failed cleanly, or found the conversation busy.
   */
  async sendJob(outboundId: string, attempt?: BackgroundJobAttempt): Promise<void> {
    await runAsSystem("send a recorded chat message", async () => {
      const row = await this.deps.prisma.messagingOutbound.findUnique({
        where: { id: outboundId },
        select: LANE_ROW,
      });
      if (!row) return;
      const inFlight = row.status === "sent" && row.providerHandle === null;
      if (!WAITING.includes(row.status) && !inFlight) return;
      const lane = laneOf(row);
      if (!lane) {
        await this.deps.prisma.messagingOutbound.updateMany({
          where: { id: row.id, status: { in: WAITING } },
          data: { status: "failed" },
        });
        return;
      }
      await this.drainLane(lane, { rowId: row.id, attempt });
    });
  }

  /**
   * The previous release's whole-outbox drain. Sends every conversation that has unsent rows,
   * so its queued jobs finish under this release. Those jobs can stay queued across releases,
   * so this goes only once none are left.
   */
  async drainAll(): Promise<void> {
    const rows = await runAsSystem("find conversations with unsent chat messages", () =>
      this.deps.prisma.messagingOutbound.findMany({
        where: { status: { in: WAITING } },
        distinct: ["identityId", "threadId"],
        select: { identityId: true, threadId: true },
      }),
    );
    await this.send(rows.flatMap((row) => laneOf(row) ?? []));
  }

  /**
   * Safety sweep, one page per call: a message waiting long after its last change whose backup
   * job is gone, or held by a worker that died, gets a fresh one. A job still waiting out a retry
   * or a busy conversation is left alone. Rows recorded by the previous release have no job. So
   * does a claim of this release whose sender died and whose job gave up, such as on a database
   * outage during its last try. The previous release's stale claims are never sent again: many of
   * them went out.
   */
  async sweepStalled(now = new Date()): Promise<void> {
    const before = new Date(now.getTime() - STALLED_OUTBOUND_MS);
    const cursor = this.sweepCursor;
    const stalled = await this.deps.prisma.messagingOutbound.findMany({
      where: {
        OR: [{ status: { in: WAITING } }, { ...IN_FLIGHT, claimedAt: { not: null } }],
        updatedAt: { lt: before },
        ...(cursor
          ? {
              AND: [
                {
                  OR: [
                    { updatedAt: { gt: cursor.at } },
                    { updatedAt: cursor.at, id: { gt: cursor.id } },
                  ],
                },
              ],
            }
          : {}),
      },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: SWEEP_BATCH,
      select: { id: true, updatedAt: true },
    });
    for (const { id } of stalled) {
      await this.deps.jobs.enqueue({
        ...messagingSendJob(id, now),
        keepExisting: true,
        replaceLockedBefore: before,
      });
    }
    const last = stalled.at(-1);
    this.sweepCursor =
      stalled.length === SWEEP_BATCH && last ? { at: last.updatedAt, id: last.id } : undefined;
    if (this.deps.prisma.messagingDeliveryReceipt) {
      await pruneStaleDeliveryReceipts(this.deps.prisma, now).catch((error) =>
        this.reportFailure("messaging delivery receipt prune error", error),
      );
    }
  }

  private sweepCursor: { at: Date; id: string } | undefined;

  /** Sends one conversation's rows in order until it is empty or has to wait. */
  private async drainLane(
    lane: OutboundLane,
    job?: { rowId: string; attempt?: BackgroundJobAttempt },
  ): Promise<void> {
    for (;;) {
      const claim = await this.claimHead(lane, job?.rowId);
      if (claim.kind === "empty") return;
      if (claim.kind === "blocked") {
        // Someone else owns the head; check back once they had their time.
        if (job) await this.deps.jobs.enqueue(messagingSendJob(job.rowId, claim.retryAt));
        return;
      }
      const { row, claimedAt } = claim;
      // The claim's last moment: past it, the backup job may send the row again.
      const deadline = claimedAt.getTime() + MESSAGING_SEND_STALE_MS - STALE_MARGIN_MS;
      const own = job?.rowId === row.id;
      const outcome = await this.sendRow(row, deadline, (late) =>
        // A call that lands after the deadline is still recorded against its own claim, and the
        // conversation carries on, so the backup job sends nothing more.
        this.settleLate(row, claimedAt, late, lane),
      );
      if (outcome.kind === "unsettled") {
        getLogger().warn("messaging send still running past its time; its backup job takes over");
        if (own)
          await this.deps.jobs.enqueue(
            messagingSendJob(row.id, new Date(deadline + STALE_MARGIN_MS + 5_000)),
          );
        return;
      }
      if (outcome.kind === "held") {
        await this.deps.prisma.messagingOutbound.updateMany({
          where: { id: row.id, ...IN_FLIGHT, updatedAt: claimedAt },
          data: { status: "pending", claimedAt: null },
        });
        if (own) {
          await this.deps.jobs.enqueue(
            messagingSendJob(row.id, new Date(Date.now() + DM_CAP_RECHECK_MS)),
          );
        }
        return;
      }
      if (outcome.kind === "error") {
        const failure = outcome.error instanceof MessagingSendError ? outcome.error : null;
        const attempt = own ? job?.attempt : undefined;
        const last = attempt !== undefined && attempt.number >= attempt.max;
        if (!failure?.permanent && !last) {
          await this.retryLater(row, claimedAt, failure?.retryAfterMs ?? null, own, outcome.error);
          return;
        }
        getLogger().warn("messaging outbound failed", {
          reason: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
        });
        await this.settle(row, claimedAt, { kind: "failed" }, outcome.attachmentName);
        continue;
      }
      await this.settle(row, claimedAt, outcome);
    }
  }

  /**
   * Records how a claimed send ended, retrying the write while the claim is still this sender's:
   * a message that went out must not be left claimed for its backup job to send again. Returns
   * false when the claim was lost, to a backup job that took over a stale one.
   */
  private async settle(
    row: LaneRow,
    claimedAt: Date,
    outcome:
      | { kind: "sent"; handle: string; provider: string | null; transport?: string }
      | { kind: "failed" },
    attachmentName: string | null = null,
  ): Promise<boolean> {
    const giveUpAt = claimedAt.getTime() + MESSAGING_SEND_STALE_MS + 60_000;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.finish(row, claimedAt, outcome, attachmentName);
      } catch (error) {
        const wait = databaseCapacityBackoffMs(attempt);
        if (Date.now() + wait >= giveUpAt) throw error;
        await sleep(wait);
      }
    }
  }

  /** A send that outlived its deadline and then went out: record it, and carry on. */
  private async settleLate(row: LaneRow, claimedAt: Date, late: SendOutcome, lane: OutboundLane) {
    if (late.kind !== "sent") return;
    try {
      if (await this.settle(row, claimedAt, late)) await this.send([lane]);
    } catch (error) {
      this.reportFailure("messaging late send bookkeeping error", error);
    }
  }

  /**
   * Claims the conversation's first waiting row for this process, under the conversation's lock.
   * Any send in flight holds the conversation, this release's or the previous one's. Anyone may
   * take a pending head; a head waiting on a retry belongs to its backup job, and so does a send
   * whose claim went stale. Such a send of this release holds the conversation until its backup
   * job settles it, so nothing behind it goes first; the previous release's is done once stale.
   */
  private async claimHead(
    lane: OutboundLane,
    ownRowId: string | undefined,
  ): Promise<
    | { kind: "empty" }
    | { kind: "blocked"; retryAt: Date }
    | { kind: "claimed"; row: LaneRow; claimedAt: Date }
  > {
    return this.deps.prisma.$transaction(async (tx) => {
      await lockLane(tx, lane);
      const now = Date.now();
      const staleBefore = new Date(now - MESSAGING_SEND_STALE_MS);
      const inFlight = await tx.messagingOutbound.findFirst({
        where: {
          ...laneWhere(lane),
          ...IN_FLIGHT,
          OR: [
            { updatedAt: { gt: staleBefore } },
            { claimedAt: { not: null }, ...(ownRowId ? { NOT: { id: ownRowId } } : {}) },
          ],
        },
        orderBy: { updatedAt: "desc" },
        select: { updatedAt: true },
      });
      if (inFlight) {
        const staleAt = inFlight.updatedAt.getTime() + MESSAGING_SEND_STALE_MS;
        // A stale one's backup job sends the rows behind it once it settles it.
        const retryAt = staleAt > now ? staleAt + 5_000 : now + MESSAGING_SEND_BACKUP_MS;
        return { kind: "blocked" as const, retryAt: new Date(retryAt) };
      }
      const head = await tx.messagingOutbound.findFirst({
        where: {
          ...laneWhere(lane),
          OR: [{ status: { in: WAITING } }, ...(ownRowId ? [{ id: ownRowId, ...IN_FLIGHT }] : [])],
        },
        orderBy: SEND_ORDER,
        select: LANE_ROW,
      });
      if (!head) return { kind: "empty" as const };
      const mine = head.id === ownRowId;
      if (head.status !== "pending" && !mine)
        return { kind: "blocked" as const, retryAt: new Date(now + MESSAGING_SEND_BACKUP_MS) };
      // Compare-and-set on what was read here, under the lock the previous release takes too, so
      // its drain and this one can never both claim the row. The claim's time identifies it.
      const claimedAt = new Date(now);
      const claimed = await tx.messagingOutbound.updateMany({
        where: {
          id: head.id,
          status: head.status,
          providerHandle: null,
          updatedAt: head.updatedAt,
        },
        data: { status: "sent", updatedAt: claimedAt, claimedAt },
      });
      if (claimed.count !== 1) return { kind: "blocked" as const, retryAt: new Date(now + 5_000) };
      return { kind: "claimed" as const, row: head, claimedAt };
    });
  }

  /**
   * Settles a row that went out, or that will never go out, and removes its backup job, if the
   * claim is still this sender's. Returns false when another sender took it over.
   */
  private async finish(
    row: LaneRow,
    claimedAt: Date,
    outcome:
      | { kind: "sent"; handle: string; provider: string | null; transport?: string }
      | { kind: "failed" },
    attachmentName: string | null = null,
  ): Promise<boolean> {
    return this.deps.prisma.$transaction(async (tx) => {
      let data: Prisma.MessagingOutboundUpdateManyMutationInput;
      let consumedReceiptId: string | null = null;
      if (outcome.kind === "sent") {
        const handle = outcome.handle ?? "";
        if (outcome.provider && handle) {
          await lockDeliveryHandle(tx, outcome.provider, handle);
        }
        const receipt =
          outcome.provider && handle && tx.messagingDeliveryReceipt
            ? await peekEarlyDeliveryReceipt(tx, {
                provider: outcome.provider,
                handle,
                transport: outcome.transport,
              })
            : {
                receiptId: null,
                status: "sent" as const,
                deliveryStatus: "accepted" as const,
                deliveryTransport: outcome.transport ?? null,
                deliveryErrorCode: null,
                deliveredAt: null,
              };
        consumedReceiptId = receipt.receiptId;
        data = {
          provider: outcome.provider,
          providerHandle: handle,
          status: receipt.status,
          deliveryStatus: receipt.deliveryStatus,
          deliveryTransport: receipt.deliveryTransport,
          deliveryErrorCode: receipt.deliveryErrorCode,
          deliveredAt: receipt.deliveredAt,
          claimedAt: null,
        };
      } else {
        data = { status: "failed", claimedAt: null };
      }
      const settled = await tx.messagingOutbound.updateMany({
        where: { id: row.id, ...IN_FLIGHT, updatedAt: claimedAt },
        data,
      });
      if (settled.count !== 1) return false;
      if (consumedReceiptId) {
        await tx.messagingDeliveryReceipt.delete({ where: { id: consumedReceiptId } });
      }
      await this.deps.jobs.cancelIn(tx, messagingSendJobKey(row.id));
      if (outcome.kind === "failed" && attachmentName) {
        // The reply's text went out on its own rows; say the file did not follow instead of
        // dropping it silently. Keyed so it is recorded once, and given the file's place so the
        // rows queued behind the file still wait for it.
        const notice = await tx.messagingOutbound.createManyAndReturn({
          data: [
            {
              idempotencyKey: `${row.idempotencyKey}:notice`,
              kind: row.kind,
              identityId: row.identityId,
              threadId: row.threadId,
              body: `Could not send "${attachmentName}".`,
              sourceMessageId: row.sourceMessageId,
              createdAt: row.createdAt,
            },
          ],
          skipDuplicates: true,
          select: { id: true },
        });
        for (const { id } of notice) {
          await this.deps.jobs.enqueueIn(
            tx,
            messagingSendJob(id, new Date(Date.now() + MESSAGING_SEND_BACKUP_MS)),
          );
        }
      }
      return true;
    });
  }

  /**
   * A clean, retryable failure. The row waits for its backup job, which runs now or at the
   * provider's retry-after. Inside that job the error goes back to the queue, so its attempt
   * count and backoff apply.
   */
  private async retryLater(
    row: LaneRow,
    claimedAt: Date,
    retryAfterMs: number | null,
    own: boolean,
    error: unknown,
  ): Promise<void> {
    const claim = { id: row.id, ...IN_FLIGHT, updatedAt: claimedAt };
    if (own) {
      await this.deps.prisma.messagingOutbound.updateMany({
        where: claim,
        data: { status: "retry", claimedAt: null },
      });
      if (retryAfterMs) throw new RetryJobLaterError(retryAfterMs, { cause: error });
      throw error;
    }
    await this.deps.prisma.$transaction(async (tx) => {
      const released = await tx.messagingOutbound.updateMany({
        where: claim,
        data: { status: "retry", claimedAt: null },
      });
      if (released.count !== 1) return;
      await this.deps.jobs.enqueueIn(
        tx,
        messagingSendJob(row.id, new Date(Date.now() + (retryAfterMs ?? 0))),
      );
    });
  }

  /**
   * Sends one claimed row. The provider gets the send timeout as its abort signal; a call that
   * cannot be aborted is waited for until the claim's deadline, and handed to `late` if it
   * settles after that, rather than abandoned.
   */
  private async sendRow(
    row: LaneRow,
    deadline: number,
    late: (outcome: SendOutcome) => Promise<void>,
  ): Promise<SendOutcome> {
    let attachmentName: string | null = null;
    const context: AdapterContext = {
      operationId: `messaging.send:${row.id}`,
      traceId: `messaging.send:${row.id}`,
      spaceId: "",
      userId: "",
      signal: AbortSignal.timeout(MESSAGING_SEND_TIMEOUT_MS),
    };
    // The row's file, read from the Space it must belong to: undefined for a text row, null when
    // the file is gone or not in that Space.
    const attach = async (spaceId: string, markdown: boolean | undefined) => {
      const artifactId = fileArtifactId(row.idempotencyKey);
      if (!artifactId) return undefined;
      const artifact = await this.deps.prisma.artifact.findFirst({
        where: { id: artifactId, spaceId },
        select: { name: true, mimeType: true, storageKey: true, userId: true },
      });
      if (!artifact) return null;
      attachmentName = markdown ? escapeAttachmentName(artifact.name) : artifact.name;
      const data = await this.deps.artifacts.get(artifact.storageKey, {
        ...context,
        spaceId,
        userId: artifact.userId,
      });
      return { name: artifact.name, mimeType: artifact.mimeType, data };
    };
    const work = (async (): Promise<SendOutcome> => {
      if (row.kind !== "dm") return this.sendToThread(row, context, attach);
      const identity = row.identityId
        ? await this.deps.prisma.messagingIdentity.findUnique({ where: { id: row.identityId } })
        : null;
      // Nothing more reaches a deactivated person's chat app, including what was queued before.
      if (!identity || (await accountDeactivated(this.deps.prisma, identity.userId)))
        return { kind: "failed" };
      const platform = await this.resolvePlatform(identity.provider);
      // Reply-only platforms keep unsolicited notices (connection invites, peer confirmations)
      // in Rakazo, even when an older release or external caller queued one.
      if (platform?.capabilities.replyOnly && isUnsolicitedDirectKey(row.idempotencyKey)) {
        return { kind: "failed" };
      }
      // A link can move or lose access while a routine reply waits for a retry.
      if (row.idempotencyKey.startsWith("routine:")) {
        if (!row.sourceMessageId) return { kind: "failed" };
        const allowed = await this.deps.prisma.$transaction(async (tx) => {
          const source = await tx.message.findUnique({
            where: { id: row.sourceMessageId! },
            select: { runId: true, threadId: true },
          });
          if (!source?.runId) return false;
          const run = await tx.run.findFirst({
            where: {
              id: source.runId,
              botId: identity.botId,
              routineReplyMessageId: row.sourceMessageId,
              routineReplyIdentityId: identity.id,
              userId: identity.userId,
              spaceId: identity.spaceId,
              OR: [{ routineId: null }, { routine: { sendToMessagingApp: true } }],
            },
            select: { id: true },
          });
          return run && isLinkedChat(tx, { ...identity, threadId: source.threadId });
        });
        if (!allowed) return { kind: "failed" };
      }
      // Enforce customer service window at send time (including retries); answers stay in Rakazo.
      if (platform?.outbound?.windowMs !== undefined) {
        const lastInbound = identity.lastInboundAt?.getTime();
        if (lastInbound === undefined || Date.now() - lastInbound >= platform.outbound.windowMs) {
          return { kind: "failed" };
        }
      }
      // Re-verify recipient eligibility at send time (including retries).
      if (
        this.deps.messaging.canSendDirect &&
        !(await this.deps.messaging.canSendDirect(identity.provider, {
          address: identity.address,
          lastInboundAt: identity.lastInboundAt,
        }))
      ) {
        return { kind: "failed" };
      }
      // Sendblue's consecutive-outbound vendor cap; other providers have no equivalent
      // limit, so do not hold Slack/WhatsApp/Telegram DMs.
      if (
        identity.provider === "sendblue" &&
        identity.outboundSinceInbound >= MESSAGING_DM_OUTBOUND_CAP
      )
        return { kind: "held" };
      const threadId = await this.resolveDirectThread(identity, context);
      const invitePair = connectInvitePair(row.idempotencyKey);
      if (invitePair) {
        const result = await this.sendConnectInvite(
          row,
          threadId,
          identity.provider,
          invitePair,
          context,
        );
        if (result.kind === "sent") await this.countOutbound(identity);
        return result;
      }
      // Scoped to the identity's Space: delivery runs across every Space.
      const attachment = await attach(identity.spaceId, platform?.outbound?.markdown);
      // Deleted since the reply was recorded, or not in this Space.
      if (attachment === null) return { kind: "failed" };
      const sent = await this.deps.messaging.sendToThread(
        {
          threadId,
          body: row.body,
          idempotencyKey: row.idempotencyKey,
          ...(attachment ? { attachment } : {}),
        },
        context,
      );
      await this.countOutbound(identity);
      return {
        kind: "sent",
        handle: sent.handle,
        provider: identity.provider,
        ...(sent.transport ? { transport: sent.transport } : {}),
      };
    })().catch((error): SendOutcome => {
      // The message is fine; the database is not. Its backup job sends it once that is back,
      // and the outage never gives the message up as failed.
      if (isDatabaseUnavailable(error)) throw error;
      if (error instanceof MessagingSendError && error.paused) return { kind: "held" };
      return { kind: "error", error, attachmentName };
    });
    return settleBy(work, deadline, late);
  }

  /**
   * Group posts, the group intro, and team-chat replies go straight to their provider thread. A
   * reply's file comes from the Space of the message that holds it.
   */
  private async sendToThread(
    row: LaneRow,
    context: AdapterContext,
    attach: (
      spaceId: string,
      markdown: boolean | undefined,
    ) => Promise<MessagingOutboundAttachment | null | undefined>,
  ): Promise<SendOutcome> {
    if (!row.threadId) return { kind: "failed" };
    const provider = providerOfThreadId(row.threadId);
    const file = fileArtifactId(row.idempotencyKey) !== null;
    const group = row.kind === "group" || row.kind === "intro";
    const source =
      row.sourceMessageId && (group || file)
        ? await this.deps.prisma.message.findUnique({
            where: { id: row.sourceMessageId },
            select: { thread: { select: { userId: true, spaceId: true } } },
          })
        : null;
    // A reply a deactivated person's bot queued for a group is not posted after all.
    if (group && source && (await accountDeactivated(this.deps.prisma, source.thread.userId)))
      return { kind: "failed" };
    const markdown = file ? (await this.resolvePlatform(provider))?.outbound?.markdown : undefined;
    const attachment = file ? source && (await attach(source.thread.spaceId, markdown)) : undefined;
    if (attachment === null) return { kind: "failed" };
    const sent = await this.deps.messaging.sendToThread(
      {
        threadId: row.threadId,
        body: row.body,
        idempotencyKey: row.idempotencyKey,
        ...(attachment ? { attachment } : {}),
      },
      context,
    );
    return {
      kind: "sent",
      handle: sent.handle,
      provider: provider || null,
      ...(sent.transport ? { transport: sent.transport } : {}),
    };
  }

  /** Never fails the send: the message is already out, so a lost count must not resend it. */
  private async countOutbound(identity: { id: string }): Promise<void> {
    await this.deps.prisma.messagingIdentity
      .update({
        where: { id: identity.id },
        data: { outboundSinceInbound: { increment: 1 } },
      })
      .catch((error) => this.reportFailure("messaging outbound counter error", error));
  }

  /**
   * Delivers a connect invite while holding the connection row lock. Revoke's status update
   * blocks behind this lock, so it cannot commit (and delete the row) between the pending check
   * and the send. Only used for rare approval DMs.
   *
   * At most once: a provider error, or a failure once the provider call has started, settles the
   * row as failed, so it is never sent again and a YES or NO never answers a request that may not
   * have arrived. A lost invite is fine; reconnecting starts a fresh cycle. A database outage
   * before the provider call leaves the row to its backup job.
   */
  private async sendConnectInvite(
    row: LaneRow,
    threadId: string,
    provider: string,
    pair: { requesterBotId: string; targetBotId: string },
    context: AdapterContext,
  ): Promise<SendOutcome> {
    let attempted = false;
    try {
      return await this.deps.prisma.$transaction(
        async (tx) => {
          const communicationAllowed = await crossSpaceCommunicationAllowed(
            tx,
            pair.requesterBotId,
            pair.targetBotId,
          );
          const locked = await tx.$queryRaw<Array<{ status: string }>>`
            SELECT status FROM agent_connections
            WHERE "requesterBotId" = ${pair.requesterBotId}
              AND "targetBotId" = ${pair.targetBotId}
            FOR UPDATE
          `;
          // An invite queued before its requester was deactivated is not sent for them.
          const requester = await tx.bot.findUnique({
            where: { id: pair.requesterBotId },
            select: { userId: true },
          });
          const requesterDeactivated =
            requester && (await accountDeactivated(tx, requester.userId));
          if (locked[0]?.status !== "pending" || !communicationAllowed || requesterDeactivated)
            return { kind: "failed" as const };
          const outbound = await tx.messagingOutbound.findUnique({
            where: { id: row.id },
            select: { id: true },
          });
          // Revoked between the claim and this lock.
          if (!outbound) return { kind: "failed" as const };
          attempted = true;
          const sent = await this.deps.messaging.sendToThread(
            { threadId, body: row.body },
            context,
          );
          return {
            kind: "sent" as const,
            handle: sent.handle,
            provider,
            ...(sent.transport ? { transport: sent.transport } : {}),
          };
        },
        { maxWait: 5_000, timeout: 20_000 },
      );
    } catch (error) {
      if (!attempted && isDatabaseUnavailable(error)) throw error;
      if (error instanceof MessagingSendError && error.paused) return { kind: "held" };
      return { kind: "failed" };
    }
  }

  /**
   * DM rows address the identity, not a thread: the conversation id is learned from inbound
   * webhooks and cached, with a provider lookup as fallback for identities that predate it.
   */
  private async resolveDirectThread(
    identity: IdentityRow,
    context: AdapterContext,
  ): Promise<string> {
    if (identity.dmThreadId) return identity.dmThreadId;
    const threadId = await this.deps.messaging.openDirectThread(
      identity.provider,
      identity.address,
      context,
    );
    await this.deps.prisma.messagingIdentity.update({
      where: { id: identity.id },
      data: { dmThreadId: threadId },
    });
    return threadId;
  }
}

/**
 * Every writer and sender of one conversation serializes here: on the person's messaging
 * identity or the group's channel row, which the previous release locks too, and on an advisory
 * lock for threads with no such row (team chat). Always in that order.
 */
export async function lockLane(tx: Prisma.TransactionClient, lane: OutboundLane): Promise<Date> {
  if (lane.identityId === null)
    await tx.$queryRaw`SELECT id FROM messaging_channels WHERE "threadId" = ${lane.threadId} FOR UPDATE`;
  else
    await tx.$queryRaw`SELECT id FROM messaging_identities WHERE id = ${lane.identityId} FOR UPDATE`;
  // Stop receipts must use the same clock as inbound arrivals, even across different hosts.
  const [{ now }] = await tx.$queryRaw<[{ now: Date }]>`SELECT clock_timestamp() AS "now"
    FROM pg_advisory_xact_lock(hashtextextended(${`messaging_outbound:${laneKey(lane)}`}, 0))`;
  return now;
}

function laneKey(lane: OutboundLane): string {
  return lane.identityId === null ? `thread:${lane.threadId}` : `dm:${lane.identityId}`;
}

function laneWhere(lane: OutboundLane): Prisma.MessagingOutboundWhereInput {
  return lane.identityId === null
    ? { identityId: null, threadId: lane.threadId }
    : { identityId: lane.identityId };
}

function laneOf(row: { identityId: string | null; threadId: string | null }): OutboundLane | null {
  if (row.identityId) return { identityId: row.identityId };
  if (row.threadId) return { identityId: null, threadId: row.threadId };
  return null;
}

/**
 * The send's outcome, or `unsettled` when it is still running at the deadline; the outcome of a
 * call that settles after that goes to `late`.
 */
async function settleBy(
  work: Promise<SendOutcome>,
  deadline: number,
  late: (outcome: SendOutcome) => Promise<void>,
): Promise<SendOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const expired = new Promise<SendOutcome>((resolve) => {
    timer = setTimeout(
      () => {
        timedOut = true;
        resolve({ kind: "unsettled" });
      },
      Math.max(0, deadline - Date.now()),
    );
  });
  // A late failure is the backup job's to retry once the claim is stale.
  work.then((outcome) => (timedOut ? late(outcome) : undefined)).catch(() => undefined);
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** `connect:{requesterBotId}:{targetBotId}`: agent-connection approval DMs. */
function connectInvitePair(
  idempotencyKey: string,
): { requesterBotId: string; targetBotId: string } | null {
  const match = /^connect:([^:]+):([^:]+)$/.exec(idempotencyKey);
  if (!match) return null;
  return { requesterBotId: match[1]!, targetBotId: match[2]! };
}

/** Outbox keys for unsolicited DMs that reply-only platforms keep inside Rakazo. */
function isUnsolicitedDirectKey(idempotencyKey: string): boolean {
  return (
    idempotencyKey.startsWith("routine:") ||
    idempotencyKey.startsWith("connect:") ||
    idempotencyKey.startsWith("command:connected:") ||
    idempotencyKey.startsWith("invite:")
  );
}

export { applyMessagingOutboundStatus };

function escapeAttachmentName(name: string): string {
  // Slack rewrites bare @mentions before rendering Markdown.
  return name
    .replace(/[\r\n]+/g, " ")
    .replace(/[\\`*_~[\]()|:!<>&]/g, "\\$&")
    .replace(/@/g, "&#64;");
}

/**
 * The artifact a reply's file row sends, from the end of its key: `msg:<message>:file:<artifact>`
 * in a 1:1 chat, `<reply key>:file:<artifact>` in a team-chat thread.
 */
function fileArtifactId(idempotencyKey: string): string | null {
  return (
    /^(?:msg|external-message|team-chat-run):[^:]+:file:([^:]+)$/.exec(idempotencyKey)?.[1] ?? null
  );
}
