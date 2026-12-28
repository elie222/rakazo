import type { JobPublisher, NotificationMessage, NotificationProvider } from "@rakazo/adapter-kit";
import type { ExpirableWaitStatus, StuckWorkStatus } from "@rakazo/core";
import {
  isStuckWorkStatus,
  STUCK_WORK_NOTICE,
  STUCK_WORK_STATUSES,
  stuckWorkAction,
  stuckWorkAgeMs,
  stuckWorkDueAfterMs,
  stuckWorkReminder,
  stuckWorkStoppedNotification,
  waitExpireAfterMs,
} from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  botChatThreadId,
  chatHoldsFor,
  chatMutedByDefault,
  expireStuckRun,
  runAttentionHears,
  runHoldsOwnSecrets,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { bestEffort } from "@rakazo/logging/best-effort";
import { ExpoPushProvider } from "../../notifications/expo-push.js";
import { notificationIdentity } from "../../notifications/notification-identity.js";
import { wakeRun } from "../wakeups/wake-run.js";
import { notificationChat, publishChatAlert } from "./run-notifications.js";

type StuckCursor = { at: Date; id: string };

const STUCK_CANDIDATE_SELECT = {
  id: true,
  status: true,
  updatedAt: true,
  wakeAt: true,
  spaceId: true,
  threadId: true,
  botId: true,
  userId: true,
  taskId: true,
  bot: {
    select: {
      name: true,
      color: true,
      avatarSet: true,
      notifyOnFinish: true,
      conversationMode: true,
      // A member's mute of the bot covers its connected conversations too.
      thread: { select: { id: true } },
    },
  },
  thread: { select: { groupId: true, externalConversationId: true } },
} as const;

type StuckCandidate<Status extends ExpirableWaitStatus = StuckWorkStatus> = {
  id: string;
  status: Status;
  updatedAt: Date;
  wakeAt?: Date | null;
  spaceId: string;
  threadId: string;
  botId: string;
  userId: string;
  taskId: string;
  bot: {
    name: string;
    color: string;
    avatarSet: string;
    notifyOnFinish: boolean;
    conversationMode?: string;
    thread?: { id: string } | null;
  };
  thread: { groupId: string | null; externalConversationId: string | null };
};

/**
 * How long a pending reminder claim counts as in flight. Longer than the Expo
 * push timeout so a live send is not treated as abandoned, and short enough
 * that a worker which stops before Expo accepts the push is retried.
 */
export const STUCK_NOTICE_CLAIM_TTL_MS = 2 * 60 * 1000;

/**
 * Remind, then cancel, queued runs and human waits that have been sitting still. The notice
 * stamp is keyed to this episode's updatedAt, so answering or reclaiming the run can remind
 * again later. A pending claim becomes delivered only after the push is accepted and is removed
 * when the push fails, so a crash or a dropped token can still remind.
 */
export async function reconcileStuckWork(deps: {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events?: ThreadEvents;
  notifications?: NotificationProvider;
  now: Date;
  batchSize: number;
  cursor?: StuckCursor;
}): Promise<StuckCursor | undefined> {
  const cursorFilter = deps.cursor
    ? {
        OR: [
          { updatedAt: { gt: deps.cursor.at } },
          { updatedAt: deps.cursor.at, id: { gt: deps.cursor.id } },
        ],
      }
    : undefined;
  const runs = await deps.prisma.run.findMany({
    where: {
      AND: [
        {
          OR: STUCK_WORK_STATUSES.map((status) => {
            const cutoff = new Date(deps.now.getTime() - stuckWorkDueAfterMs(status));
            return {
              status,
              updatedAt: { lte: cutoff },
              ...(status === "queued"
                ? { OR: [{ wakeAt: null }, { wakeAt: { lte: cutoff } }] }
                : {}),
            };
          }),
        },
        ...(cursorFilter ? [cursorFilter] : []),
      ],
    },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: deps.batchSize,
    select: STUCK_CANDIDATE_SELECT,
  });

  const due = runs.flatMap((run) => {
    const candidate = readyStuckRun(run, deps.now);
    return candidate ? [candidate] : [];
  });
  const notices = due.length
    ? await deps.prisma.event.findMany({
        where: {
          runId: { in: due.map((run) => run.id) },
          type: "thread.meta",
          payload: { path: ["notice"], equals: STUCK_WORK_NOTICE },
        },
        select: { runId: true, payload: true },
      })
    : [];

  for (const run of due) {
    const alreadyNotified = notices.some(
      (notice) => notice.runId === run.id && noticeIsDelivered(notice.payload, run.updatedAt),
    );
    const action = stuckWorkAction({
      status: run.status,
      ageMs: stuckWorkAgeMs(stuckSince(run), deps.now),
      alreadyNotified,
    });
    try {
      if (action === "notify") await remindStuckRun(deps, run);
      else if (action === "expire") await expireOne(deps, run);
    } catch (error) {
      getLogger().error("stuck work", error);
    }
  }

  const last = runs.at(-1);
  if (runs.length < deps.batchSize || !last || !(last.updatedAt instanceof Date)) return undefined;
  return { at: last.updatedAt, id: last.id };
}

// A scheduled run is not stuck before it becomes eligible to execute.
function stuckSince(run: { status: string; updatedAt: Date; wakeAt?: Date | null }): Date {
  return run.status === "queued" && run.wakeAt && run.wakeAt > run.updatedAt
    ? run.wakeAt
    : run.updatedAt;
}

function readyStuckRun(
  run: Omit<Partial<StuckCandidate>, "status"> & { id: string; status?: string },
  now: Date,
): StuckCandidate | null {
  if (!run.status || !isStuckWorkStatus(run.status)) return null;
  if (!(run.updatedAt instanceof Date)) return null;
  if (
    stuckWorkAgeMs(
      stuckSince({ status: run.status, updatedAt: run.updatedAt, wakeAt: run.wakeAt }),
      now,
    ) < stuckWorkDueAfterMs(run.status)
  )
    return null;
  if (!run.spaceId || !run.threadId || !run.botId || !run.userId || !run.taskId) return null;
  if (!run.bot || !run.thread) return null;
  return {
    id: run.id,
    status: run.status,
    updatedAt: run.updatedAt,
    wakeAt: run.wakeAt,
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    userId: run.userId,
    taskId: run.taskId,
    bot: run.bot,
    thread: run.thread,
  };
}

/** Reminders are for the person whose run it is, as its questions are. */
async function noticesEnabled(
  prisma: PrismaClient,
  run: StuckCandidate<ExpirableWaitStatus>,
  /** The notice asks the owner to act, so a mute they chose does not hide it. */
  ownerAttention = false,
): Promise<boolean> {
  // A connected conversation reads the bot chat's mute, as its push does. A private bot's mute
  // lives on the member's own chat, so the shared thread is not a safe stand-in for it.
  const privateChat =
    Boolean(run.thread.externalConversationId) && run.bot.conversationMode === "private";
  const botThreadId = run.thread.externalConversationId
    ? privateChat
      ? await bestEffort("private bot chat lookup", botChatThreadId(prisma, run.botId, run.userId))
      : run.bot.thread?.id
    : undefined;
  // An unreadable private chat keeps an ordinary reminder quiet; an attention notice still asks.
  if (privateChat && !botThreadId && !ownerAttention) return false;
  const holds = await chatHoldsFor(prisma, run.threadId, [run.userId], botThreadId).catch(
    (error) => {
      getLogger().error("chat hold lookup", error);
      return undefined;
    },
  );
  const mutedByDefault = chatMutedByDefault(run.bot, run.thread.groupId);
  // Unread: an expiry must not wait on a retry, while a reminder can afford to stay quiet. A
  // bot silent by its own switch stays silent, as it does for the push.
  if (!holds) return ownerAttention && !mutedByDefault;
  const muted = holds.get(run.userId)?.muted;
  return ownerAttention ? runAttentionHears({ muted, mutedByDefault }) : !(muted ?? mutedByDefault);
}

type StuckNoticePayload = {
  notice?: unknown;
  updatedAt?: unknown;
  state?: unknown;
  claimedAt?: unknown;
};

function stuckNoticePayload(payload: unknown): StuckNoticePayload | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as StuckNoticePayload;
  if (record.notice !== STUCK_WORK_NOTICE || typeof record.updatedAt !== "string") return null;
  return record;
}

/** A stamp counts as delivered once the push was accepted. Pending claims do not. */
function noticeIsDelivered(payload: unknown, updatedAt: Date): boolean {
  const record = stuckNoticePayload(payload);
  if (!record || record.updatedAt !== updatedAt.toISOString()) return false;
  return record.state !== "pending";
}

function pendingClaimFresh(payload: unknown, updatedAt: Date, now: Date): boolean {
  const record = stuckNoticePayload(payload);
  if (!record) return false;
  if (record.state !== "pending" || record.updatedAt !== updatedAt.toISOString()) return false;
  if (typeof record.claimedAt !== "string") return false;
  const claimedAt = Date.parse(record.claimedAt);
  if (!Number.isFinite(claimedAt)) return false;
  const age = now.getTime() - claimedAt;
  return age >= 0 && age < STUCK_NOTICE_CLAIM_TTL_MS;
}

function deliveredNotice(run: StuckCandidate): Prisma.InputJsonValue {
  return {
    notice: STUCK_WORK_NOTICE,
    updatedAt: run.updatedAt.toISOString(),
    state: "delivered",
  };
}

async function remindStuckRun(
  deps: {
    prisma: PrismaClient;
    events?: ThreadEvents;
    notifications?: NotificationProvider;
    now: Date;
  },
  run: StuckCandidate,
) {
  // A skipped push (notices off, no provider, or no push token yet) stays unmarked
  // so a later sweep can still remind during this same wait.
  // A takeover reminder asks the owner to act, so their own mute does not hide it.
  const ownerAttention = run.status === "waiting_takeover";
  if (!deps.notifications || !(await noticesEnabled(deps.prisma, run, ownerAttention))) return;
  if (!(await pushCanDeliver(deps.notifications, run.userId, run.spaceId))) return;
  const claimId = await withTransactionRetry(() =>
    deps.prisma.$transaction(
      (tx) => claimStuckReminder(tx, run, deps.now),
      THREAD_LOCK_TRANSACTION_OPTIONS,
    ),
  );
  if (!claimId) return;
  const reminder = stuckWorkReminder(run.status, run.bot.name);
  const message = {
    kind: reminder.kind,
    title: reminder.title,
    body: reminder.body,
    botId: run.botId,
    threadId: run.threadId,
    // A queued reminder is ordinary news; muting the chat hides it, unlike a question.
    ...(ownerAttention ? {} : { attention: false }),
  };
  const delivery = await sendStuckNotice(deps.notifications, run, message);
  if (delivery === "delivered") {
    // After the push, so a failed push that is retried does not alert open apps twice.
    publishChatAlert(
      deps.events,
      run,
      message,
      run.thread.groupId,
      run.thread.externalConversationId,
    );
    await withTransactionRetry(() =>
      deps.prisma.$transaction(
        (tx) => markStuckNoticeDelivered(tx, claimId, run),
        THREAD_LOCK_TRANSACTION_OPTIONS,
      ),
    );
    return;
  }
  await withTransactionRetry(() => deps.prisma.$transaction((tx) => clearStuckNotice(tx, claimId)));
}

async function pushCanDeliver(
  notifications: NotificationProvider,
  userId: string,
  spaceId: string,
): Promise<boolean> {
  if (!(notifications instanceof ExpoPushProvider)) return true;
  return notifications.hasPushRecipient(userId, spaceId);
}

async function claimStuckReminder(
  tx: Prisma.TransactionClient,
  run: StuckCandidate,
  now: Date,
): Promise<string | null> {
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${run.threadId} FOR UPDATE`;
  const current = await tx.run.findUnique({
    where: { id: run.id },
    select: { status: true, updatedAt: true },
  });
  if (
    !current ||
    current.status !== run.status ||
    current.updatedAt.getTime() !== run.updatedAt.getTime()
  ) {
    return null;
  }
  const existing = await tx.event.findMany({
    where: {
      runId: run.id,
      type: "thread.meta",
      payload: { path: ["notice"], equals: STUCK_WORK_NOTICE },
    },
    select: { payload: true },
  });
  if (existing.some((notice) => noticeIsDelivered(notice.payload, current.updatedAt))) return null;
  if (existing.some((notice) => pendingClaimFresh(notice.payload, current.updatedAt, now))) {
    return null;
  }
  await tx.event.deleteMany({
    where: {
      runId: run.id,
      type: "thread.meta",
      AND: [
        { payload: { path: ["notice"], equals: STUCK_WORK_NOTICE } },
        { payload: { path: ["updatedAt"], equals: current.updatedAt.toISOString() } },
        { payload: { path: ["state"], equals: "pending" } },
      ],
    },
  });
  const claimed = await appendEventInTransaction(tx, {
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    type: "thread.meta",
    runId: run.id,
    payload: {
      notice: STUCK_WORK_NOTICE,
      updatedAt: current.updatedAt.toISOString(),
      state: "pending",
      claimedAt: now.toISOString(),
    },
  });
  return claimed.id;
}

async function markStuckNoticeDelivered(
  tx: Prisma.TransactionClient,
  eventId: string,
  run: StuckCandidate,
) {
  await tx.$queryRaw`SELECT id FROM threads WHERE id = ${run.threadId} FOR UPDATE`;
  const payload = deliveredNotice(run);
  const updated = await tx.event.updateMany({
    where: { id: eventId },
    data: { payload },
  });
  if (updated.count > 0) return;
  // A slower push can finish after another sweep expired and deleted its pending claim,
  // or after the chat was cleared / run moved on. Only record delivery if the run is still
  // in the same stuck episode.
  const current = await tx.run.findUnique({
    where: { id: run.id },
    select: { status: true, updatedAt: true },
  });
  if (
    !current ||
    current.status !== run.status ||
    current.updatedAt.getTime() !== run.updatedAt.getTime()
  ) {
    return;
  }
  const existing = await tx.event.findMany({
    where: {
      runId: run.id,
      type: "thread.meta",
      payload: { path: ["notice"], equals: STUCK_WORK_NOTICE },
    },
    select: { payload: true },
  });
  if (existing.some((notice) => noticeIsDelivered(notice.payload, run.updatedAt))) return;
  await tx.event.deleteMany({
    where: {
      runId: run.id,
      type: "thread.meta",
      AND: [
        { payload: { path: ["notice"], equals: STUCK_WORK_NOTICE } },
        { payload: { path: ["updatedAt"], equals: run.updatedAt.toISOString() } },
        { payload: { path: ["state"], equals: "pending" } },
      ],
    },
  });
  await appendEventInTransaction(tx, {
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    type: "thread.meta",
    runId: run.id,
    payload: {
      notice: STUCK_WORK_NOTICE,
      updatedAt: run.updatedAt.toISOString(),
      state: "delivered",
    },
  });
}

async function clearStuckNotice(tx: Prisma.TransactionClient, eventId: string) {
  await tx.event.deleteMany({ where: { id: eventId } });
}

/**
 * A question stays open, but a run that took a login or code for itself cannot keep it, or the
 * redaction built from it, past the expiry: end that wait the way a stuck one ends. Returns when to
 * look again while the run is still waiting and younger than that.
 */
export async function expireWaitHoldingSecrets(
  deps: {
    prisma: PrismaClient;
    jobs: JobPublisher;
    events?: ThreadEvents;
    notifications?: NotificationProvider;
    now: Date;
  },
  runId: string,
): Promise<Date | undefined> {
  const run = await deps.prisma.run.findUnique({
    where: { id: runId },
    select: STUCK_CANDIDATE_SELECT,
  });
  if (run?.status !== "waiting_input") return undefined;
  const due = new Date(run.updatedAt.getTime() + waitExpireAfterMs());
  if (due > deps.now) return due;
  if (!(await runHoldsOwnSecrets(deps.prisma, run))) return undefined;
  await expireOne(deps, { ...run, status: "waiting_input" });
  return undefined;
}

async function expireOne(
  deps: {
    prisma: PrismaClient;
    jobs: JobPublisher;
    events?: ThreadEvents;
    notifications?: NotificationProvider;
    now: Date;
  },
  run: StuckCandidate<ExpirableWaitStatus>,
) {
  const expired = await withTransactionRetry(() =>
    deps.prisma.$transaction(
      (tx) =>
        expireStuckRun(tx, {
          runId: run.id,
          threadId: run.threadId,
          status: run.status,
          updatedAt: run.updatedAt,
          now: deps.now,
          respectScheduledWake: true,
        }),
      THREAD_LOCK_TRANSACTION_OPTIONS,
    ),
  );
  if (!expired) return;
  await deps.events?.notify(run.threadId, expired.seq);
  await deps.events?.publishSpaceChange?.(run.spaceId, "runs");
  if (expired.continuationRunId) await wakeRun(deps.jobs, expired.continuationRunId);
  // Expiring the run comes first: a slow mute lookup must not hold a secret-holding wait open.
  // Only a run that asked the member to act bypasses their mute; a queued run is ordinary news.
  const ownerAttention = run.status !== "queued";
  const hears = await noticesEnabled(deps.prisma, run, ownerAttention);
  if (!hears) return;
  const stopped = stuckWorkStoppedNotification(run.status, run.bot.name);
  const message = {
    kind: stopped.kind,
    title: stopped.title,
    body: stopped.body,
    botId: run.botId,
    threadId: run.threadId,
    ...(ownerAttention ? {} : { attention: false }),
  };
  publishChatAlert(
    deps.events,
    run,
    message,
    run.thread.groupId,
    run.thread.externalConversationId,
  );
  if (deps.notifications) await sendStuckNotice(deps.notifications, run, message);
}

type StuckNoticeDelivery = "delivered" | "undeliverable" | "failed";

async function sendStuckNotice(
  notifications: NotificationProvider,
  run: StuckCandidate<ExpirableWaitStatus>,
  message: NotificationMessage,
): Promise<StuckNoticeDelivery> {
  const context = {
    operationId: "notify",
    traceId: run.botId,
    spaceId: run.spaceId,
    userId: run.userId,
    botId: run.botId,
    signal: new AbortController().signal,
  };
  try {
    const notice = {
      ...message,
      sender: await notificationIdentity({ id: run.botId, ...run.bot }),
      ...notificationChat(message.kind, run.thread.groupId, run.thread.externalConversationId),
    };
    if (notifications instanceof ExpoPushProvider) {
      return await notifications.deliver(notice, context);
    }
    await notifications.send(notice, context);
    return "delivered";
  } catch (error) {
    getLogger().error("stuck work notification", error);
    return "failed";
  }
}
