import { createHash, randomUUID } from "node:crypto";
import type {
  BackgroundJob,
  BackgroundJobPayloads,
  JobPublisher,
  MeetingJoinRequest,
  MeetingObservation,
  MeetingProvider,
} from "@rakazo/adapter-kit";
import { MeetingJoinRejected } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import {
  hasLeftMeeting,
  MEETING_LEFT_STATUSES,
  MeetingPlatformSchema,
  MeetingStatusSchema,
} from "@rakazo/contracts";
import { ClientError, deadlineSignal } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  holdSession,
  isSpaceMember,
  LeaseHeldError,
  lockRows,
  minuteKindHourMicros,
  runAsSystem,
  runAsSystemInTransaction,
  sessionFundedSeconds,
  sessionStartFunded,
  sessionTimeLeft,
  settleSession,
  timedHoldEndsAt,
  withLease,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { parseMeetingUrl } from "./meeting-link.js";
import {
  countSpaceMeetingsForDay,
  countSpaceMeetingsInPastDay,
  keepDeletedBotMeetingsCounted,
  MEETING_DAILY_LIMIT,
} from "./meeting-quota.js";
import { sendMeetingRecap } from "./meeting-recap.js";
import {
  meetingTranscriptArtifact,
  readMeetingAttendance,
  readMeetingTurns,
} from "./meeting-transcript.js";

const MINUTE = 60_000;
const WORK_TIMEOUT = 25_000;
const BACKUP_AFTER = WORK_TIMEOUT + 5_000;
/** Well inside WORK_TIMEOUT, so waiting on attendance never costs the transcript. */
export const ATTENDANCE_DEADLINE = 8_000;
export const MEETING_SESSION_DURATION = 2 * 60 * MINUTE + 5 * MINUTE;
const TRANSCRIPT_DEADLINE = 15 * MINUTE;
/** A bot is sent only when this much of its time can be funded. */
const START_MIN_SECONDS = 2 * 60;
/** Statuses in which a bot is in, or on its way into, a call and its time is held. */
const HELD_STATUSES = new Set(["joining", "waiting", "joined", "leaving"]);
const CREDITS_REFUSAL = "Not enough credits for a meeting bot. Add credits in Billing.";

type Work = BackgroundJobPayloads["meeting.work"];
type JobAction = Work["action"];
type Job = Extract<BackgroundJob, { name: "meeting.work" }>;
type Session = Awaited<ReturnType<PrismaClient["meetingSession"]["findUniqueOrThrow"]>>;
const errors = {
  admission: "The bot wasn’t admitted to the meeting.",
  capture: "The bot didn’t receive permission to capture the meeting.",
  transcript: "The meeting transcript couldn’t be created.",
  join: "The bot couldn’t join the meeting.",
  credits: "Out of credits for meetings. Add credits in Billing.",
};

function workJob(sessionId: string, action: JobAction, availableAt = new Date()): Job {
  return {
    name: "meeting.work",
    payload: { sessionId, action },
    availableAt,
    replaceKey: workKey(sessionId, action),
    queueName: `meeting:${sessionId}`,
  };
}

function workKey(sessionId: string, action: JobAction) {
  return `meeting:${sessionId}:${action}`;
}

/** Renews the session's credit hold at `availableAt`, or leaves when it cannot. */
function holdJob(sessionId: string, availableAt: Date): Job {
  const job = workJob(sessionId, "reconcile", availableAt);
  job.payload.hold = true;
  job.replaceKey = `meeting:${sessionId}:hold`;
  return job;
}

export class MeetingService {
  private readonly providerId: string | undefined;

  constructor(
    private readonly deps: {
      prisma: PrismaClient;
      provider?: MeetingProvider;
      jobs: JobPublisher;
      events: ThreadEvents;
      spaceIds?: ReadonlySet<string>;
      liveVoice?: boolean;
      buildJoin?: (input: MeetingJoinRequest) => Promise<MeetingJoinRequest> | MeetingJoinRequest;
    },
  ) {
    this.providerId = deps.provider?.describe().id;
  }

  enabled(spaceId: string) {
    return Boolean(this.deps.provider) && (this.deps.spaceIds?.has(spaceId) ?? true);
  }

  voiceAvailable(spaceId: string) {
    return this.enabled(spaceId) && this.deps.liveVoice === true;
  }

  async visible(actor: Actor, botId?: string) {
    if (this.enabled(actor.spaceId)) return true;
    return Boolean(
      await this.deps.prisma.meetingSession.findFirst({
        where: { spaceId: actor.spaceId, userId: actor.userId, botId, status: "ready" },
        select: { id: true },
      }),
    );
  }

  /** What an hour of a bot costs on the credit ledger; zero where it is not charged. */
  private hourMicros() {
    return minuteKindHourMicros(
      "meeting",
      this.deps.provider?.describe().capabilities.minuteCostUsd,
    );
  }

  private provider(): MeetingProvider {
    if (!this.deps.provider) {
      throw new ClientError("SERVICE_UNAVAILABLE", "The meeting provider is unavailable.");
    }
    return this.deps.provider;
  }

  async list(actor: Actor, botId: string) {
    await this.bot(actor, botId);
    // Upcoming calendar reservations have their own view. Show only calls the provider has started
    // reporting, so skipping a reservation adds no history. A booked call is dated by its start,
    // or by the last report if it was removed or moved before then.
    const rows = await this.deps.prisma.$queryRaw<
      {
        id: string;
        platform: string;
        status: string;
        error: string | null;
        heldUntil: Date | null;
        closedAt: Date | null;
        tookPlaceAt: Date;
      }[]
    >`
      SELECT id, platform, status, error, "heldUntil", "closedAt",
        CASE WHEN "scheduledFor" IS NULL THEN "createdAt"
          ELSE LEAST("scheduledFor", "receivedAt") END AS "tookPlaceAt"
      FROM meeting_sessions
      WHERE "spaceId" = ${actor.spaceId} AND "userId" = ${actor.userId} AND "botId" = ${botId}
        AND ("scheduledFor" IS NULL OR ("receivedAt" IS NOT NULL AND status <> 'scheduled'))
      ORDER BY "tookPlaceAt" DESC, id DESC
      LIMIT 50`;
    const enabled = this.enabled(actor.spaceId);
    const funded = enabled
      ? await sessionFundedSeconds(this.deps.prisma, "meeting", actor, this.hourMicros())
      : null;
    return {
      enabled,
      ...(funded !== null &&
        funded >= START_MIN_SECONDS &&
        funded < MEETING_SESSION_DURATION / 1000 && { availableSeconds: funded }),
      setupRequired: enabled
        ? undefined
        : this.deps.provider
          ? ("space" as const)
          : ("provider" as const),
      meetings: rows.map((row) => ({
        id: row.id,
        platform: MeetingPlatformSchema.parse(row.platform),
        status: MeetingStatusSchema.parse(row.status),
        createdAt: row.tookPlaceAt.getTime(),
        transcriptAvailable: row.status === "ready",
        error: row.error ?? undefined,
        ...(row.heldUntil &&
          !row.closedAt &&
          HELD_STATUSES.has(row.status) && {
            endsAt: timedHoldEndsAt(row.heldUntil).toISOString(),
          }),
      })),
    };
  }

  async join(actor: Actor, botId: string, input: string, shareTranscript = false) {
    this.requireEnabled(actor.spaceId);
    const bot = await this.bot(actor, botId);
    const meeting = parseMeetingUrl(input);
    if (!this.provider().describe().capabilities.platforms.includes(meeting.platform)) {
      throw new ClientError("BAD_REQUEST", "This meeting platform is unavailable.");
    }
    const { prisma, jobs } = this.deps;
    if (!(await this.startFunded(actor)))
      throw new ClientError("TOO_MANY_REQUESTS", CREDITS_REFUSAL);
    const activeKey = createHash("sha256")
      .update(JSON.stringify([actor.spaceId, bot.id, meeting.platform, meeting.key]))
      .digest("hex");
    // Serialize just admission bookkeeping for this Space. The lease ends before the provider call.
    const sessionId = await withLease(
      prisma,
      `meeting-admission:${actor.spaceId}`,
      { ttlMs: 15_000 },
      async () =>
        prisma.$transaction(async (tx) => {
          const now = new Date();
          const atLimit = await runAsSystemInTransaction(
            tx,
            "count meetings against Space allowance",
            async () =>
              (await countSpaceMeetingsForDay(tx, actor.spaceId, now)) >= MEETING_DAILY_LIMIT ||
              (await countSpaceMeetingsInPastDay(tx, actor.spaceId, now)) >= MEETING_DAILY_LIMIT,
          );
          if (atLimit) {
            throw new ClientError(
              "TOO_MANY_REQUESTS",
              "This Space reached its daily meeting limit.",
            );
          }
          const id = randomUUID();
          const expiresAt = new Date(Date.now() + MEETING_SESSION_DURATION);
          await tx.meetingSession.create({
            data: {
              id,
              spaceId: actor.spaceId,
              userId: actor.userId,
              botId,
              platform: meeting.platform,
              provider: this.provider().describe().id,
              meetingUrl: meeting.url,
              shareTranscript,
              status: "joining",
              activeKey,
              expiresAt,
            },
          });
          await jobs.enqueueIn(tx, workJob(id, "join", new Date(Date.now() + BACKUP_AFTER)));
          await jobs.enqueueIn(tx, workJob(id, "expire", expiresAt));
          return id;
        }),
    ).catch((error: unknown) => {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "P2002"
      ) {
        throw new ClientError("CONFLICT", "This bot has already been sent to that meeting.");
      }
      if (error instanceof LeaseHeldError) {
        throw new ClientError("CONFLICT", "A meeting is already being started. Try again.");
      }
      throw error;
    });
    await this.notify(actor.spaceId);
    await this.attempt(sessionId, "join");
  }

  async leave(actor: Actor, sessionId: string) {
    const row = await this.session(actor, sessionId);
    if (row.closedAt || hasLeftMeeting(row.status)) return;
    if (row.provider !== this.providerId) {
      throw new ClientError("SERVICE_UNAVAILABLE", "Remove the bot from the meeting directly.");
    }
    const leave = await this.deps.prisma.$transaction((tx) => this.prepareLeave(tx, sessionId));
    await this.notify(actor.spaceId);
    await leave?.();
  }

  /** Whether the member's organization can fund a bot's first minutes. */
  startFunded(owner: Pick<Actor, "spaceId" | "userId">) {
    const { prisma } = this.deps;
    return sessionStartFunded(prisma, "meeting", owner, this.hourMicros(), START_MIN_SECONDS);
  }

  /** Fails a scheduled bot that has not joined because its credits ran out. */
  async closeForCredits(sessionId: string) {
    const now = new Date();
    const closed = await this.deps.prisma.meetingSession.updateManyAndReturn({
      where: { id: sessionId, closedAt: null, status: "scheduled" },
      data: {
        status: "failed",
        error: errors.credits,
        closedAt: now,
        receivedAt: now,
        activeKey: null,
      },
      select: { spaceId: true },
    });
    if (closed[0]) await this.notify(closed[0].spaceId);
  }

  async prepareLeave(tx: Prisma.TransactionClient, sessionId: string) {
    const { count } = await tx.meetingSession.updateMany({
      where: {
        id: sessionId,
        closedAt: null,
        status: { notIn: [...MEETING_LEFT_STATUSES] },
      },
      data: { status: "leaving" },
    });
    if (count)
      await this.deps.jobs.enqueueIn(
        tx,
        workJob(sessionId, "leave", new Date(Date.now() + BACKUP_AFTER)),
      );
    return count ? () => this.attempt(sessionId, "leave") : undefined;
  }

  async transcript(actor: Actor, sessionId: string) {
    const row = await this.session(actor, sessionId, true);
    if (row.status !== "ready" || row.transcript === null) {
      throw new ClientError("NOT_FOUND", "The meeting transcript is unavailable.");
    }
    const attendance = readMeetingAttendance(row.id, row.attendees);
    return {
      botId: row.botId,
      turns: readMeetingTurns(row.id, row.transcript),
      ...(attendance && {
        attendees: attendance.attendees,
        attendeesComplete: attendance.complete,
      }),
      artifactAvailable:
        row.shareTranscript &&
        Boolean(
          await this.deps.prisma.artifact.findUnique({
            where: { meetingSessionId: row.id },
            select: { id: true },
          }),
        ),
    };
  }

  async shareTranscript(actor: Actor, sessionId: string) {
    const row = await this.session(actor, sessionId, true);
    if (row.status !== "ready" || row.transcript === null)
      throw new ClientError("NOT_FOUND", "The meeting transcript is unavailable.");
    const artifact = meetingTranscriptArtifact(row, readMeetingTurns(row.id, row.transcript));
    const artifactAdded = await this.deps.prisma.$transaction(async (tx) => {
      const { count } = await tx.meetingSession.updateMany({
        where: { id: row.id, userId: actor.userId, spaceId: actor.spaceId, status: "ready" },
        data: { shareTranscript: true },
      });
      if (!count) return false;
      const saved = await tx.artifact.createMany({ data: artifact, skipDuplicates: true });
      return saved.count > 0;
    });
    await this.notify(row.spaceId, artifactAdded);
  }

  async deleteTranscript(actor: Actor, sessionId: string) {
    const row = await this.session(actor, sessionId);
    if (row.status !== "ready") return;
    const artifactDeleted = await this.deps.prisma.$transaction(async (tx) => {
      const { count } = await tx.meetingSession.updateMany({
        where: { id: sessionId, status: "ready" },
        data: { transcript: null, attendees: null, status: "ended" },
      });
      if (!count) return false;
      const deleted = await tx.artifact.deleteMany({
        where: { spaceId: row.spaceId, meetingSessionId: row.id },
      });
      if (row.recordingId)
        await this.deps.jobs.enqueueIn(
          tx,
          workJob(sessionId, "cleanup", new Date(Date.now() + BACKUP_AFTER)),
        );
      return deleted.count > 0;
    });
    await this.notify(actor.spaceId, artifactDeleted);
    if (row.recordingId && row.provider === this.providerId)
      await this.attempt(sessionId, "cleanup");
  }

  parseWebhook(body: string, headers: Headers) {
    return this.provider().verifyWebhook(body, headers);
  }

  async accept(observation: MeetingObservation) {
    const { prisma } = this.deps;
    const providerId = this.provider().describe().id;
    const row = await runAsSystem("resolve signed meeting webhook", async () => {
      const known = await prisma.meetingSession.findUnique({
        where: {
          provider_externalId: { provider: providerId, externalId: observation.externalId },
        },
      });
      if (known || !observation.sessionId) return known;
      return prisma.meetingSession.findFirst({
        where: {
          id: observation.sessionId,
          provider: this.providerId,
          externalId: null,
          OR: [
            { status: { in: ["scheduled", "joining", "waiting", "leaving"] } },
            { status: "failed", requestedAt: { not: null } },
          ],
        },
      });
    });
    if (!row) return;
    const actions = await this.observe(row.id, observation);
    if (!row.closedAt && !(await this.member(row))) {
      await this.stopForDepartedMember(row);
    }
    for (const action of actions) void this.attempt(row.id, action);
  }

  async stopForDepartedMember(owner: Pick<Actor, "spaceId" | "userId">) {
    if (!this.providerId) return;
    const { prisma, jobs } = this.deps;
    const ids = await runAsSystem("stop meetings for a departed Space member", () =>
      prisma.$transaction(async (tx) => {
        const rows = await tx.meetingSession.updateManyAndReturn({
          where: {
            spaceId: owner.spaceId,
            userId: owner.userId,
            provider: this.providerId,
            closedAt: null,
            status: { in: ["joining", "waiting", "joined", "leaving"] },
          },
          data: { status: "leaving" },
          select: { id: true },
        });
        await jobs.enqueueManyIn(
          tx,
          rows.map(({ id }) => workJob(id, "leave", new Date(Date.now() + BACKUP_AFTER))),
        );
        return rows.map(({ id }) => id);
      }),
    );
    if (ids.length) await this.notify(owner.spaceId);
    for (const id of ids) void this.attempt(id, "leave");
  }

  async recordBotRetirements(
    tx: Prisma.TransactionClient,
    bot: { spaceId: string; id: string },
  ): Promise<Job[]> {
    await keepDeletedBotMeetingsCounted(tx, bot);
    if (!this.providerId) return [];
    const sessions = await runAsSystemInTransaction(
      tx,
      "find provider sessions for deleted bot",
      () =>
        tx.meetingSession.findMany({
          where: {
            botId: bot.id,
            spaceId: bot.spaceId,
            provider: this.providerId,
            OR: [
              { externalId: { not: null }, closedAt: null },
              { recordingId: { not: null } },
              { scheduledFor: { not: null }, closedAt: null },
            ],
          },
          select: {
            id: true,
            provider: true,
            externalId: true,
            recordingId: true,
            closedAt: true,
            scheduledFor: true,
          },
        }),
    );
    const retirements = sessions.map((row) => {
      const job = workJob(row.id, "expire", new Date(Date.now() + BACKUP_AFTER));
      job.payload.detached = {
        scheduled: !!row.scheduledFor && !row.closedAt,
        provider: row.provider,
        externalId: row.closedAt ? undefined : (row.externalId ?? undefined),
        recordingId: row.recordingId ?? undefined,
      };
      return job;
    });
    if (retirements.length) await this.deps.jobs.enqueueManyIn(tx, retirements);
    return retirements;
  }

  async retireDeletedBotSessions(jobs: readonly Job[]) {
    await Promise.all(
      jobs.map(async (job) => {
        await bestEffort(
          "retire deleted bot meeting",
          (async () => {
            await this.work(job.payload);
            // A create with a lost response can become visible after the first lookup.
            // Keep the delayed backup for a second check when deletion had no provider ID.
            if (job.payload.detached?.scheduled && !job.payload.detached.externalId) return;
            await this.deps.jobs.cancel(job.replaceKey!);
          })(),
        );
      }),
    );
  }

  async work(payload: Work) {
    const { prisma } = this.deps;
    return runAsSystem("perform meeting recovery work", () =>
      withLease(
        prisma,
        `meeting-work:${payload.sessionId}`,
        { ttlMs: 60_000, signal: AbortSignal.timeout(WORK_TIMEOUT) },
        async ({ signal }) => {
          const row = await prisma.meetingSession.findFirst({
            where: { id: payload.sessionId, provider: this.providerId },
            omit: { meetingUrl: false },
          });
          if (row && payload.hold) return this.checkHold(row.id, signal);
          if (!row) {
            const retired = payload.detached;
            if (retired?.provider === this.providerId && retired) {
              const provider = this.provider();
              if (retired.externalId || retired.scheduled) {
                const current = retired.externalId
                  ? await provider.get(retired.externalId, signal)
                  : await withLease(
                      prisma,
                      `meeting-schedule:${payload.sessionId}`,
                      { ttlMs: 30_000, signal },
                      (held) => provider.find(payload.sessionId, held.signal),
                    );
                const alreadyLeft =
                  current?.status === "ended" ||
                  current?.status === "processing" ||
                  (current?.status === "failed" &&
                    (current.error === "join" || current.error === "admission"));
                if (current && !alreadyLeft) {
                  await provider.leave(current.externalId, signal, {
                    scheduled: !!retired.scheduled,
                  });
                }
                if (current?.recordingId)
                  await provider.deleteRecording(current.recordingId, signal);
              }
              if (retired.recordingId) await provider.deleteRecording(retired.recordingId, signal);
            }
            return;
          }
          switch (payload.action) {
            case "join":
              return this.dispatch(row, signal);
            case "leave":
            case "expire":
              await this.remove(row, signal);
              break;
            case "reconcile":
              await this.reconcile(row, signal);
              break;
            case "transcript":
            case "transcript-check":
              await this.importTranscript(row, signal, payload.action === "transcript-check");
              break;
            case "cleanup":
              await this.cleanupRecording(row, signal);
              break;
          }
        },
      ),
    );
  }

  private async dispatch(row: Session, signal: AbortSignal) {
    const { prisma, jobs } = this.deps;
    const provider = this.provider();
    if (row.externalId || row.closedAt || row.status !== "joining") return;
    if (row.expiresAt.getTime() <= Date.now()) {
      await this.finish(row, "failed", errors.join);
      return;
    }
    if (row.requestedAt) {
      // The provider may have accepted a request whose response we lost. Never create a second bot.
      const recovered = await provider.find(row.id, signal);
      if (!recovered) throw new Error("Waiting to reconcile the meeting join");
      await this.observe(row.id, recovered);
      return;
    }
    const bot = await prisma.bot.findFirst({
      where: { id: row.botId, spaceId: row.spaceId, archivedAt: null },
      select: { name: true },
    });
    if (!row.meetingUrl || !bot || !(await this.member(row))) {
      await this.finish(row, "failed", errors.join);
      return;
    }
    const input: MeetingJoinRequest = {
      sessionId: row.id,
      meetingUrl: row.meetingUrl,
      platform: MeetingPlatformSchema.parse(row.platform),
      botName: meetingBotName(bot.name),
      expiresAt: row.expiresAt,
    };
    const time = await holdSession(prisma, "meeting", row.id, this.hourMicros());
    if (time?.usedUp) {
      await this.finish(row, "failed", CREDITS_REFUSAL);
      return;
    }
    if (time) {
      await jobs.enqueue(holdJob(row.id, time.checkAt));
      await this.notify(row.spaceId);
    }
    const { count } = await prisma.meetingSession.updateMany({
      // The per-session lease owns dispatch. Save when the create was sent so recovery knows
      // a missing response could already have created a participant.
      where: { id: row.id, externalId: null, status: "joining" },
      data: { requestedAt: new Date() },
    });
    if (!count) return;
    try {
      const request = this.deps.buildJoin ? await this.deps.buildJoin(input) : input;
      const observation = await provider.join(request, signal);
      await this.observe(row.id, observation);
      // The bot record can be deleted while a vendor request is in flight.
      if (!(await prisma.meetingSession.count({ where: { id: row.id } }))) {
        const cleanup = workJob(row.id, "expire", new Date(Date.now() + BACKUP_AFTER));
        cleanup.payload.detached = { provider: row.provider, externalId: observation.externalId };
        await jobs.enqueue(cleanup);
        await provider.leave(observation.externalId, signal);
        await jobs.cancel(workKey(row.id, "expire"));
      }
    } catch (error) {
      if (!(error instanceof MeetingJoinRejected)) throw error;
      if (error.retryAfterMs === undefined) {
        await this.finish(row, "failed", errors.join);
      } else {
        await prisma.$transaction(async (tx) => {
          await tx.meetingSession.updateMany({
            where: { id: row.id, externalId: null, status: "joining" },
            data: { requestedAt: null },
          });
          await jobs.enqueueIn(
            tx,
            workJob(row.id, "join", new Date(Date.now() + error.retryAfterMs!)),
          );
        });
        return "rescheduled";
      }
    }
  }

  private async remove(row: Session, signal: AbortSignal) {
    const { prisma, jobs } = this.deps;
    const provider = this.provider();
    if (row.closedAt) return;
    if (!row.externalId) {
      const recovered = row.requestedAt ? await provider.find(row.id, signal) : null;
      if (recovered) {
        await this.observe(row.id, recovered);
        await this.remove({ ...row, externalId: recovered.externalId }, signal);
        return;
      }
      if (row.requestedAt && row.expiresAt.getTime() > Date.now()) {
        throw new Error("Waiting to reconcile the meeting before removing it");
      }
      await this.finish(row, row.status === "leaving" ? "ended" : "failed");
      return;
    }
    await prisma.meetingSession.updateMany({
      where: {
        id: row.id,
        closedAt: null,
        status: { notIn: ["failed", ...MEETING_LEFT_STATUSES] },
      },
      data: { status: "leaving" },
    });
    const result = await provider.leave(row.externalId, signal, {
      scheduled: !!row.scheduledFor && !row.receivedAt,
    });
    if (result) {
      const actions = await this.observe(row.id, result);
      // The transaction has already written the backup for any next step.
      for (const action of actions) {
        if (action === "transcript") {
          const updated = await prisma.meetingSession.findUniqueOrThrow({ where: { id: row.id } });
          await this.importTranscript(updated, signal);
          await jobs.cancel(workKey(row.id, action));
        }
      }
    } else {
      await jobs.enqueue(workJob(row.id, "reconcile", new Date(Date.now() + BACKUP_AFTER)));
    }
    await this.notify(row.spaceId);
  }

  private async reconcile(row: Session, signal: AbortSignal) {
    if (!row.externalId || ["joined", "ready", "ended"].includes(row.status)) return;
    const provider = this.provider();
    const current = await provider.get(row.externalId, signal);
    if (!current) {
      await this.finish(row, "ended");
      return;
    }
    await this.observe(row.id, current);
  }

  private async importTranscript(row: Session, signal: AbortSignal, deadline = false) {
    const { prisma, jobs } = this.deps;
    const provider = this.provider();
    if (!row.recordingId || row.status !== "processing") return;
    if (!(await this.member(row))) {
      await provider.deleteRecording(row.recordingId, signal);
      await this.finish(row, "ended");
      return;
    }
    const artifact =
      deadline && row.transcriptId
        ? { id: row.transcriptId, ready: await provider.transcriptReady(row.transcriptId, signal) }
        : await provider.requestTranscript(row.recordingId, signal);
    if (!artifact.ready) {
      if (deadline) {
        await this.finish(row, "failed", errors.transcript);
        return;
      }
      await prisma.$transaction(async (tx) => {
        const { count } = await tx.meetingSession.updateMany({
          where: { id: row.id, status: "processing", transcriptId: null },
          data: { transcriptId: artifact.id },
        });
        if (count) {
          await jobs.enqueueIn(
            tx,
            workJob(row.id, "transcript-check", new Date(Date.now() + TRANSCRIPT_DEADLINE)),
          );
        }
      });
      return;
    }
    const bot = await prisma.bot.findUnique({ where: { id: row.botId }, select: { name: true } });
    const turns = await provider.downloadTranscript(artifact.id, signal, { selfName: bot?.name });
    // A transcript without attendees beats none, so a failed or slow attendee read only leaves
    // them out; only the import's own signal fails the import.
    const attendance = provider.describe().capabilities.attendees
      ? await bestEffort(
          "read meeting attendees",
          provider.downloadAttendees?.(
            row.recordingId,
            deadlineSignal(ATTENDANCE_DEADLINE, signal),
            {
              selfName: bot ? meetingBotName(bot.name) : undefined,
            },
          ),
        )
      : undefined;
    signal.throwIfAborted();
    const transcriptArtifact = await prisma.$transaction(async (tx) => {
      const [updated] = await tx.meetingSession.updateManyAndReturn({
        select: { shareTranscript: true },
        where: { id: row.id, status: "processing", recordingId: row.recordingId },
        data: {
          status: "ready",
          transcript: JSON.stringify(turns),
          attendees: attendance ? JSON.stringify(attendance) : null,
          transcriptId: artifact.id,
          error: null,
        },
      });
      if (!updated) return undefined;
      const savedArtifact = updated.shareTranscript
        ? await tx.artifact.create({
            data: meetingTranscriptArtifact(row, turns),
            select: { id: true, name: true, mimeType: true, size: true },
          })
        : undefined;
      const cleanup = workJob(row.id, "cleanup", new Date(Date.now() + BACKUP_AFTER));
      cleanup.payload.detached = { provider: row.provider, recordingId: row.recordingId! };
      await jobs.enqueueIn(tx, cleanup);
      return savedArtifact;
    });
    if (transcriptArtifact && turns.some(({ text }) => text.trim()))
      await bestEffort("send meeting recap", sendMeetingRecap(this.deps, row, transcriptArtifact));
    await this.notify(row.spaceId, Boolean(transcriptArtifact));
    await this.cleanupRecording({ ...row, recordingId: row.recordingId }, signal);
    await jobs.cancel(workKey(row.id, "cleanup"));
  }

  private async cleanupRecording(row: Session, signal: AbortSignal) {
    if (!row.recordingId) return;
    await this.provider().deleteRecording(row.recordingId, signal);
    await this.deps.prisma.meetingSession.updateMany({
      where: { id: row.id, recordingId: row.recordingId },
      data: { recordingId: null },
    });
  }

  private async observe(id: string, event: MeetingObservation): Promise<JobAction[]> {
    const { prisma, jobs } = this.deps;
    const actions = await runAsSystem("apply meeting provider observation", () =>
      prisma.$transaction(async (tx) => {
        await lockRows(tx, { meeting_sessions: id });
        const row = await tx.meetingSession.findUnique({ where: { id } });
        if (
          !row ||
          row.provider !== this.providerId ||
          (row.externalId && row.externalId !== event.externalId)
        )
          return;
        if (row.receivedAt && event.occurredAt < row.receivedAt && !event.recordingId) return;
        const next = nextObservation(row, event);
        if (!row.externalId || next.data) {
          await tx.meetingSession.update({
            where: { id },
            data: { externalId: event.externalId, meetingUrl: null, ...next.data },
          });
        }
        if (
          (!row.externalId &&
            (!event.status || event.status === "joining" || event.status === "waiting")) ||
          (!row.closedAt && event.status === "processing" && !event.recordingId)
        ) {
          const wait = event.status === "processing" ? 2 * MINUTE : 4 * MINUTE;
          await jobs.enqueueIn(tx, workJob(id, "reconcile", new Date(Date.now() + wait)));
        }
        if (!row.externalId && !row.closedAt) {
          const expiry = workJob(id, "expire", row.expiresAt);
          expiry.payload.detached = { provider: row.provider, externalId: event.externalId };
          await jobs.enqueueIn(tx, expiry);
        }
        for (const action of next.actions) {
          await jobs.enqueueIn(tx, workJob(id, action, new Date(Date.now() + BACKUP_AFTER)));
        }
        return { spaceId: row.spaceId, actions: next.actions };
      }),
    );
    if (!actions) return [];
    await this.notify(actions.spaceId);
    await this.checkHold(id);
    return actions.actions;
  }

  /**
   * Charges a closed session its exact time, and renews an open one's credit hold near its end. A
   * bot the organization can no longer fund leaves the meeting, and the session says why. One in
   * a call that nothing holds yet, a calendar bot or one the previous release sent, is held from
   * now. `signal` is the meeting's work lease, when the caller holds it.
   */
  private async checkHold(id: string, signal?: AbortSignal) {
    const { prisma } = this.deps;
    await runAsSystem("check a meeting's credit hold", async () => {
      const row = await prisma.meetingSession.findUnique({ where: { id } });
      if (!row) return;
      if (row.closedAt) {
        await settleSession(prisma, "meeting", id);
        return;
      }
      if (!HELD_STATUSES.has(row.status)) return;
      const time = await sessionTimeLeft(prisma, "meeting", id, this.hourMicros());
      if (!time) return;
      if (!time.usedUp) {
        await this.deps.jobs.enqueue(holdJob(id, time.checkAt));
        // Clients re-read the bot's time limit, which a renewal moves.
        await this.notify(row.spaceId);
        return;
      }
      // A bot already leaving is charged until it is out; leaving again would not end it sooner.
      if (row.status === "leaving") return;
      const leave = await prisma.$transaction(async (tx) => {
        await tx.meetingSession.updateMany({
          where: { id, closedAt: null },
          data: { error: errors.credits },
        });
        return this.prepareLeave(tx, id);
      });
      await this.notify(row.spaceId);
      if (!leave) return;
      if (!signal) await leave();
      else
        await this.remove(await prisma.meetingSession.findUniqueOrThrow({ where: { id } }), signal);
    });
  }

  private async finish(row: Session, status: "ended" | "failed", error?: string) {
    await this.deps.prisma.meetingSession.updateMany({
      where: { id: row.id, status: row.status, closedAt: row.closedAt },
      data: { status, error, closedAt: new Date(), activeKey: null, meetingUrl: null },
    });
    await settleSession(this.deps.prisma, "meeting", row.id);
    await this.notify(row.spaceId);
  }

  private async attempt(sessionId: string, action: JobAction) {
    await bestEffort(
      "start meeting work",
      (async () => {
        const result = await this.work({ sessionId, action });
        if (result !== "rescheduled") await this.deps.jobs.cancel(workKey(sessionId, action));
      })(),
    );
  }

  private async bot(actor: Actor, botId: string) {
    const bot = await this.deps.prisma.bot.findFirst({
      where: { id: botId, spaceId: actor.spaceId, archivedAt: null },
      select: { id: true, name: true },
    });
    if (!bot) throw new ClientError("NOT_FOUND", "Bot not found.");
    return bot;
  }

  private async session(actor: Actor, id: string, includeTranscript = false) {
    const row = await this.deps.prisma.meetingSession.findFirst({
      where: { id, spaceId: actor.spaceId, userId: actor.userId },
      omit: { transcript: !includeTranscript, attendees: !includeTranscript },
    });
    if (!row) throw new ClientError("NOT_FOUND", "Meeting not found.");
    return row;
  }

  private async member(row: Pick<Session, "spaceId" | "userId">) {
    return isSpaceMember(this.deps.prisma, row, { activeAccount: true });
  }

  private requireEnabled(spaceId: string) {
    if (!this.enabled(spaceId))
      throw new ClientError("FORBIDDEN", "Meetings are unavailable in this Space.");
  }

  private async notify(spaceId: string, artifactsChanged = false) {
    const meetings = this.deps.events.publishSpaceChange?.(spaceId, "meetings");
    if (artifactsChanged) {
      await Promise.all([meetings, this.deps.events.publishSpaceChange?.(spaceId, "artifacts")]);
      return;
    }
    await meetings;
  }
}

function nextObservation(
  row: Session,
  event: MeetingObservation,
): {
  data?: Prisma.MeetingSessionUpdateInput;
  actions: JobAction[];
} {
  const actions: JobAction[] = [];
  if (
    row.status === "ready" ||
    (row.status === "ended" && row.transcriptId) ||
    (row.status === "failed" &&
      row.closedAt &&
      (event.status === "ended" || event.status === "processing") &&
      !event.recordingId)
  )
    return { actions };
  if (!event.status) return { actions };
  if (event.recordingId && row.recordingId && event.recordingId !== row.recordingId)
    return { actions };
  let status = event.status;
  let closedAt = row.closedAt;
  if (event.status === "processing" || event.status === "ended") {
    closedAt ??= event.occurredAt;
    if (event.status === "ended" && row.recordingId) status = "processing";
    if (event.recordingId) actions.push("transcript");
  } else if (event.status === "failed") {
    if (event.error === "join" || event.error === "admission") closedAt ??= event.occurredAt;
    else if (!closedAt) actions.push("leave");
  } else {
    if (row.status === "failed" && !row.externalId && row.requestedAt) {
      return { data: { closedAt: null }, actions: ["leave"] };
    }
    if (row.closedAt) return { actions };
    if (row.status === "leaving" || row.status === "failed") return { actions: ["leave"] };
    if (row.status === "joined" || (row.status === "waiting" && event.status === "joining"))
      return { actions };
  }
  if (row.error && status === "ended") status = "failed";
  return {
    data: {
      status,
      receivedAt:
        row.receivedAt && row.receivedAt > event.occurredAt ? row.receivedAt : event.occurredAt,
      closedAt,
      ...(closedAt ? { activeKey: null } : {}),
      recordingId: event.recordingId ?? row.recordingId,
      transcriptId: event.transcriptId ?? row.transcriptId,
      ...(event.error ? { error: errors[event.error] } : {}),
    },
    actions,
  };
}

/** The name the bot shows in a call, so its own seat can be told apart from the people in it. */
function meetingBotName(name: string) {
  return `${name.slice(0, 88)} · Rakazo`;
}
