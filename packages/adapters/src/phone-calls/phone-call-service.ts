import { randomBytes } from "node:crypto";
import type {
  JobPublisher,
  NotificationProvider,
  PhoneCallObservation,
  RealtimeFanout,
  TelephonyProvider,
} from "@rakazo/adapter-kit";
import {
  phoneCallHangupJob,
  phoneCallHangupJobKey,
  phoneCallHoldJob,
  phoneCallRecoverJob,
  phoneCallRecoverJobKey,
  phoneCallWakeJob,
  phoneCallWakeJobKey,
} from "@rakazo/adapter-kit";
import type {
  MessageBlock,
  PhoneCallEndReason,
  PhoneCallLine,
  PhoneCallStatus,
  PhoneCallTranscript,
} from "@rakazo/contracts";
import { abortableDelay, ClientError, deadlineSignal, sliceWellFormed } from "@rakazo/core";
import type { HeldLease, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  assertLeaseHeld,
  createThreadMessageInTransaction,
  holdSession,
  minuteKindHourMicros,
  runAsSystem,
  runAsTenant,
  sessionFundedSeconds,
  sessionTimeLeft,
  settleSession,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { z } from "zod";
import { advisoryLock } from "../locks/advisory-lock.js";
import { runLeaseFor } from "../runs/assembly/run-messages.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import type { PhoneCallBlock } from "./phone-call-cards.js";
import {
  appendPhoneCallLines,
  changePhoneCallCard,
  phoneCallCardNonce,
  showPhoneCallTimeLimit,
  updatePhoneCallCard,
} from "./phone-call-cards.js";
import { callIdFor, hashToken } from "./phone-call-identity.js";
import { readPhoneCallLines } from "./phone-call-readers.js";
import {
  ENDED_BY,
  hangUpProviderCall,
  mediaPending,
  PHONE_MEDIA_TAIL_MS,
  phoneCallLeaseKey,
  phoneCallRecoverAt,
  publishPhoneCallId,
  recoverPhoneMedia,
  renewPhoneCallRecovery,
  settleLateHangup,
} from "./phone-call-recovery.js";
import type { PlaceCallInput } from "./phone-call-request.js";
import { phoneVoiceRefusal } from "./phone-call-voice.js";
import { callRunStopped, createCallWake } from "./phone-call-wakes.js";
import { activeRun, runTakenOver, userPhoneLine } from "./phone-lines.js";

const NO_PENDING_HANGUP = { endReason: null, userHangupPending: false } as const;

export const PHONE_CALL_ROUTES = {
  media: "/api/phone-calls/media",
  status: "/api/phone-calls/events",
  inbound: "/api/phone-calls/inbound",
} as const;

/** What a caller to one of the deployment's numbers hears. */
export const PHONE_LINE_INBOUND_MESSAGE =
  "This number only places calls for an assistant and cannot take calls. Goodbye.";

type MediaHolder = { stopped?: AbortSignal; lease: HeldLease };

const RING_SECONDS = 45;
/** A call is placed only when this much of it can be funded. */
const START_MIN_SECONDS = 2 * 60;
const CREDITS_REFUSAL = "Not enough credits for a call. Add credits in Billing.";
/** End reasons a request to end the call sets before the provider confirms it. */
const REQUESTED_ENDS = new Set(["ended_by_user", "failed", "completed", "time_limit"]);

/** Topic a call's holder listens on for new user lines and hang-ups; the payload names nothing. */
export const phoneCallTopic = phoneCallLeaseKey;

export interface TelephonyLimits {
  maxNumbers: number;
  dailyCalls: number;
  maxCallMinutes: number;
}

export interface PhoneCallServiceDeps {
  checkVoice(owner: PhoneCallActor, signal: AbortSignal): Promise<void>;
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "notify">;
  jobs: JobPublisher;
  realtime?: Pick<RealtimeFanout, "publish">;
  notifications?: NotificationProvider;
  telephony: TelephonyProvider;
  /** Which provider rows belong to, e.g. "twilio". */
  providerId: string;
  /** HTTPS origin the provider reaches this deployment at. */
  publicOrigin: string;
  limits: TelephonyLimits;
  /** Spaces the deployment offers calls in; undefined means all. */
  spaceIds?: ReadonlySet<string>;
}

/** Who acts on a call from its card: its owner, in the Space it belongs to. */
export type PhoneCallActor = { userId: string; spaceId: string };

export type PlaceCallRun = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
};

/**
 * Phone calls a bot places for its user: placing them, following their status, ending them and
 * waking the bot with the outcome. The process carrying a call's audio runs it through
 * `PhoneCallBridge`; any process can place, observe, end or recover one.
 */
export class PhoneCallService {
  constructor(private readonly deps: PhoneCallServiceDeps) {}

  enabled(spaceId: string): boolean {
    return !this.deps.spaceIds || this.deps.spaceIds.has(spaceId);
  }

  get limits(): TelephonyLimits {
    return this.deps.limits;
  }

  get telephony(): TelephonyProvider {
    return this.deps.telephony;
  }

  /** What an hour of a call costs on the credit ledger; zero where calls are not charged. */
  private hourMicros() {
    return minuteKindHourMicros(
      "telephony",
      this.deps.telephony.describe().capabilities.minuteCostUsd,
    );
  }

  streamUrl(): string {
    const url = new URL(PHONE_CALL_ROUTES.media, this.deps.publicOrigin);
    url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
    return url.href;
  }

  inboundUrl(): string {
    return new URL(PHONE_CALL_ROUTES.inbound, this.deps.publicOrigin).href;
  }

  statusUrl(): string {
    return new URL(PHONE_CALL_ROUTES.status, this.deps.publicOrigin).href;
  }

  /** Whether the user still needs a number bought before their first call. */
  async needsLine(userId: string): Promise<boolean> {
    const line = await runAsSystem("check for a user's phone line", () =>
      this.deps.prisma.phoneLine.findUnique({
        where: { userId_provider: { userId, provider: this.deps.providerId } },
        select: { id: true },
      }),
    );
    return !line;
  }

  /** Places an approved call. Returns what the bot should know, never throws for a refusal. */
  async place(
    run: PlaceCallRun,
    input: PlaceCallInput,
    effectKey: string,
    executor: Pick<ExecutorDeps, "runLease">,
    signal: AbortSignal,
  ): Promise<{ ok: true; callId: string; status: PhoneCallStatus } | { error: string }> {
    if (!this.enabled(run.spaceId)) return { error: "Phone calls are not available here." };
    const callId = callIdFor(effectKey);
    const existing = await runAsSystem("find a placed call", () =>
      this.deps.prisma.phoneCall.findUnique({ where: { id: callId }, select: { status: true } }),
    );
    if (existing) return { ok: true, callId, status: existing.status as PhoneCallStatus };
    // Checked again under the lock below; this keeps a refused call from buying a number.
    const refused = await runAsSystem("count a user's calls today", () =>
      this.dailyLimitRefusal(this.deps.prisma, run.userId),
    );
    if (refused) return refused;
    const funded = await sessionFundedSeconds(
      this.deps.prisma,
      "telephony",
      run,
      this.hourMicros(),
    );
    if (funded !== null && funded < START_MIN_SECONDS) return { error: CREDITS_REFUSAL };
    const voiceRefused = await phoneVoiceRefusal(this.deps.checkVoice, run, signal);
    if (voiceRefused) return voiceRefused;
    const lease = runLeaseFor(executor, run.id);
    const line = await userPhoneLine(this.deps, run, lease, signal, this.inboundUrl());
    if ("error" in line) return line;
    const token = randomBytes(32).toString("base64url");
    const maxSeconds = this.deps.limits.maxCallMinutes * 60;
    const block: PhoneCallBlock = {
      kind: "phone_call",
      callId,
      to: input.to,
      toLabel: input.name,
      goal: input.goal,
      status: "dialing",
      lines: 0,
      ...(funded !== null && funded < maxSeconds && { availableSeconds: funded }),
    };
    const created = await runAsSystem("record a placed call", () =>
      this.deps.prisma.$transaction(
        async (
          tx,
        ): Promise<
          { error: string } | { status: string } | { seq: number; firstResponse: boolean }
        > => {
          await advisoryLock(tx, "phone-call-daily", run.userId);
          // A retry of the same step may have placed it while this one waited for the lock.
          const placed = await tx.phoneCall.findUnique({
            where: { id: callId },
            select: { status: true },
          });
          if (placed) return placed;
          const refused = await this.dailyLimitRefusal(tx, run.userId);
          if (refused) return refused;
          await tx.phoneCall.create({
            data: {
              id: callId,
              spaceId: run.spaceId,
              userId: run.userId,
              botId: run.botId,
              threadId: run.threadId,
              runId: run.id,
              lineId: line.id,
              provider: this.deps.providerId,
              toNumber: input.to,
              toLabel: input.name,
              goal: input.goal,
              facts: input.facts,
              language: input.language ?? null,
              status: "dialing",
              streamTokenHash: hashToken(token),
              maxSeconds,
            },
          });
          signal.throwIfAborted();
          const blocks: MessageBlock[] = [block];
          const message = await createThreadMessageInTransaction(tx, {
            threadId: run.threadId,
            botId: run.botId,
            runId: run.id,
            role: "bot",
            blocks,
            clientNonce: phoneCallCardNonce(callId),
            markUnread: true,
            lease,
          });
          const event = await appendEventInTransaction(tx, {
            spaceId: run.spaceId,
            threadId: run.threadId,
            botId: run.botId,
            runId: run.id,
            lease,
            type: "thread.message.created",
            payload: { messageId: message.id, role: "bot", blocks },
          });
          // Settles the call if its status never arrives and no process takes its audio.
          await this.deps.jobs.enqueueIn(
            tx,
            phoneCallRecoverJob(callId, new Date(Date.now() + (RING_SECONDS + 60) * 1000)),
          );
          return { seq: event.seq, firstResponse: event.firstResponse };
        },
        THREAD_LOCK_TRANSACTION_OPTIONS,
      ),
    );
    if ("error" in created) return created;
    if ("status" in created) return { ok: true, callId, status: created.status as PhoneCallStatus };
    await bestEffort(
      "notify a placed call",
      this.deps.events.notify(
        run.threadId,
        created.seq,
        created.firstResponse ? run.id : undefined,
      ),
    );
    // Ringing is held too, but only the answered call is charged.
    const time = await holdSession(this.deps.prisma, "telephony", callId, this.hourMicros());
    if (time?.usedUp) {
      await this.finish(callId, { reason: "failed", wake: false });
      return { error: CREDITS_REFUSAL };
    }
    if (time) {
      await this.deps.jobs.enqueue(phoneCallHoldJob(callId, time.checkAt));
      await bestEffort("show a call's time limit", showPhoneCallTimeLimit(this.deps, callId));
    }
    let placed: { externalId: string };
    try {
      if (!(await activeRun(this.deps.prisma, run, lease)) || signal.aborted) {
        await this.finish(callId, { reason: "ended_by_user", wake: false });
        return { error: "The call is no longer active." };
      }
      placed = await this.deps.telephony.placeCall(
        {
          from: line.number,
          to: input.to,
          stream: { url: this.streamUrl(), parameters: { callId, token } },
          statusUrl: this.statusUrl(),
          timeLimitSeconds: maxSeconds,
          ringSeconds: RING_SECONDS,
        },
        AbortSignal.timeout(30_000),
      );
    } catch (error) {
      getLogger().warn("phone_call.place_failed", { callId, error });
      // The tool result tells the bot; a wake would tell it twice.
      await this.finish(callId, { reason: "failed", wake: false });
      return { error: "The call could not be placed. Try again later." };
    }
    await this.started(callId, placed.externalId).catch(async (error: unknown) => {
      // Without its id on the row nothing could settle the call, so it must not go on.
      await bestEffort(
        "hang up an unrecorded call",
        this.deps.telephony.hangUp(placed.externalId, AbortSignal.timeout(15_000)),
      );
      throw error;
    });
    const owned = await activeRun(this.deps.prisma, run, lease);
    if (!owned || signal.aborted) {
      // A worker that took the run over goes on with this call, so it stays up.
      if (!owned && (await runTakenOver(this.deps.prisma, run)))
        return { error: "The call is no longer active." };
      await this.end(run, callId);
      return { error: "The call is no longer active." };
    }
    return { ok: true, callId, status: "dialing" };
  }

  private async dailyLimitRefusal(
    client: Pick<PrismaClient, "phoneCall">,
    userId: string,
  ): Promise<{ error: string } | undefined> {
    const since = new Date(Date.now() - 24 * 60 * 60_000);
    const today = await client.phoneCall.count({ where: { userId, createdAt: { gt: since } } });
    if (today < this.deps.limits.dailyCalls) return undefined;
    return { error: `You can place at most ${this.deps.limits.dailyCalls} calls a day.` };
  }

  /**
   * Records the provider's id for the call. The media stream can start before the placing
   * process saves it, so whichever comes first does.
   */
  async started(callId: string, externalId: string): Promise<void> {
    const call = await publishPhoneCallId(this.deps, callId, externalId);
    if (call?.lateHangup) {
      await bestEffort(
        "hang up after late placement",
        this.recover(callId).catch(async (error) => {
          await this.retryHangup(callId);
          throw error;
        }),
      );
      return;
    }
    if (call?.hangUp) {
      // The ID is durable. completeHangup schedules its own retry on failure.
      await bestEffort(
        "hang up during placement",
        this.completeHangup(callId, externalId, "ended_by_user"),
      );
      return;
    }
    if (!call || call.status === "ended") {
      await bestEffort(
        "hang up an ended call",
        this.deps.telephony.hangUp(externalId, AbortSignal.timeout(15_000)),
      );
    }
  }

  /** Applies a provider status callback. */
  async observe(observation: PhoneCallObservation): Promise<void> {
    const call = await runAsSystem("find a call by provider id", () =>
      this.deps.prisma.phoneCall.findUnique({
        where: {
          provider_externalId: {
            provider: this.deps.providerId,
            externalId: observation.externalId,
          },
        },
        select: { id: true, threadId: true, status: true },
      }),
    );
    if (!call || call.status === "ended") return;
    if (observation.status === "ringing") return;
    if (observation.status === "answered") {
      if (call.status !== "dialing") return;
      await this.answered(call);
      return;
    }
    await this.finish(call.id, {
      reason: ENDED_BY[observation.status],
      durationSeconds: observation.durationSeconds,
    });
  }

  async setStatus(
    call: { id: string; threadId: string },
    status: "connected" | "on_hold",
    lease: HeldLease,
  ): Promise<boolean> {
    return this.transition(call, status === "connected" ? "on_hold" : "connected", status, lease);
  }

  /** A late answer must never undo a hold or reset the connection time. */
  async answered(call: { id: string; threadId: string }, at = new Date()): Promise<void> {
    await this.transition(call, "dialing", "connected", at);
  }

  private async transition(
    call: { id: string; threadId: string },
    from: "dialing" | "connected" | "on_hold",
    status: "connected" | "on_hold",
    source: Date | HeldLease,
  ): Promise<boolean> {
    const card = await runAsSystem("update a call's status", () =>
      this.deps.prisma.$transaction(async (tx) => {
        // Match finish and thread deletion: lock the thread before updating the call.
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${call.threadId} FOR UPDATE`;
        const moved = await tx.phoneCall.updateMany({
          where: {
            id: call.id,
            threadId: call.threadId,
            status: from === "dialing" ? from : { in: [from, status] },
            ...NO_PENDING_HANGUP,
          },
          data: { status, connectedAt: source instanceof Date ? source : undefined },
        });
        if (!moved.count) return false as const;
        if (!(source instanceof Date)) await assertLeaseHeld(tx, source);
        return changePhoneCallCard(tx, call, (block) =>
          block.status === status ? null : { ...block, status },
        );
      }, THREAD_LOCK_TRANSACTION_OPTIONS),
    );
    if (card) {
      void bestEffort(
        "notify a phone call card change",
        this.deps.events.notify(call.threadId, card.seq),
      );
    }
    return card !== false;
  }

  /** Records transcript lines, refreshes the card's count, and returns how many fit. */
  async addLines(
    call: { id: string; threadId: string },
    lines: PhoneCallLine[],
    source: HeldLease | "user",
    batchId?: string,
  ): Promise<number> {
    const { length, added } = await runAsSystem("record call transcript lines", () =>
      this.deps.prisma.$transaction((tx) =>
        appendPhoneCallLines(tx, call.id, lines, source, batchId),
      ),
    );
    // Lines the call recorded as it ended still count, so the card can show them.
    await updatePhoneCallCard(
      this.deps,
      call,
      // Appends can finish out of order; the count only grows.
      (block) => (block.lines >= length ? null : { ...block, lines: length }),
      true,
    );
    return added;
  }

  /** Shows or clears what the call agent is waiting on the user for, and alerts them. */
  async setQuestion(
    call: { id: string; threadId: string; botId: string; userId: string; spaceId: string },
    question: string | undefined,
  ): Promise<void> {
    const text = question ? sliceWellFormed(question.trim(), 300) : undefined;
    const next = await updatePhoneCallCard(this.deps, call, (block) => {
      if (block.question === text) return null;
      const { question: _old, ...rest } = block;
      return text ? { ...rest, question: text } : rest;
    });
    if (!next || !text || !this.deps.notifications) return;
    const bot = await runAsSystem("name the calling bot", () =>
      this.deps.prisma.bot.findUnique({ where: { id: call.botId }, select: { name: true } }),
    );
    await this.deps.notifications
      .send(
        {
          kind: "help",
          title: bot?.name ?? "Your call",
          body: `${next.toLabel} needs: ${text}`,
          botId: call.botId,
          threadId: call.threadId,
        },
        {
          operationId: `phone-call-question:${call.id}`,
          traceId: call.id,
          spaceId: call.spaceId,
          userId: call.userId,
          botId: call.botId,
          signal: AbortSignal.timeout(15_000),
        },
      )
      .catch((error: unknown) => getLogger().warn("phone_call.question_push_failed", { error }));
  }

  /**
   * Ends the call on the row and its card once, wakes the bot with the outcome, and drops the
   * recover job. A user who ended it keeps that as the reason.
   */
  async finish(
    callId: string,
    input: {
      reason: PhoneCallEndReason;
      outcome?: string;
      durationSeconds?: number;
      endedAt?: Date;
      /** False when the bot already learns the result some other way. */
      wake?: boolean;
      unplaced?: boolean;
    },
  ): Promise<void> {
    const result = await runAsSystem("finish a phone call", () =>
      this.deps.prisma.$transaction(async (tx) => {
        // Thread before call, as a thread's deletion takes them, so the two never deadlock.
        const target = await tx.phoneCall.findUnique({
          where: { id: callId },
          select: { threadId: true },
        });
        if (!target) return null;
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${target.threadId} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM phone_calls WHERE id = ${callId} FOR UPDATE`;
        // Read through the client: toLabel and outcome are sealed content.
        const call = await tx.phoneCall.findUnique({
          where: { id: callId },
          select: {
            id: true,
            spaceId: true,
            userId: true,
            botId: true,
            threadId: true,
            runId: true,
            toLabel: true,
            externalId: true,
            status: true,
            endReason: true,
            userHangupPending: true,
            outcome: true,
            connectedAt: true,
            maxSeconds: true,
          },
        });
        if (!call || call.status === "ended") return null;
        // Placement may have published an ID since recovery read the call.
        if (input.unplaced && call.externalId) return { recheck: true };
        const given = input.outcome && sliceWellFormed(input.outcome, 2000);
        const outcome = given || call.outcome || undefined;
        const endedAt = input.endedAt ?? new Date();
        const durationSeconds =
          input.durationSeconds ??
          (call.connectedAt
            ? Math.max(0, Math.round((endedAt.getTime() - call.connectedAt.getTime()) / 1000))
            : undefined);
        // The provider reports a call it cut at the limit as completed.
        const cut = input.reason === "completed" && (durationSeconds ?? 0) >= call.maxSeconds - 5;
        const requested = call.userHangupPending ? "ended_by_user" : call.endReason;
        const reason =
          requested && REQUESTED_ENDS.has(requested)
            ? (requested as PhoneCallEndReason)
            : cut
              ? "time_limit"
              : input.reason;
        // A remote hangup can arrive before the speech provider emits its last words.
        const media = input.wake !== false && (await mediaPending(tx, callId));
        // The first socket may still be authenticating when a short call completes.
        const opening =
          input.wake !== false && !media && input.reason === "completed" && !requested;
        const wakePending = media || opening;
        await tx.phoneCall.update({
          where: { id: callId },
          data: {
            status: "ended",
            wakePending,
            handoverUntil: opening ? new Date(Date.now() + PHONE_MEDIA_TAIL_MS) : undefined,
            userHangupPending: false,
            endReason: reason,
            outcome: outcome ?? null,
            endedAt,
          },
        });
        await this.deps.jobs.cancelIn(tx, phoneCallRecoverJobKey(callId));
        if (requested) await this.deps.jobs.cancelIn(tx, phoneCallHangupJobKey(callId));
        if (wakePending)
          await this.deps.jobs.enqueueIn(
            tx,
            phoneCallWakeJob(callId, call.threadId, phoneCallRecoverAt()),
          );
        // The card ends with the call, so it never shows a live call that is over.
        const card = await changePhoneCallCard(tx, call, (block) => {
          const { question: _question, ...rest } = block;
          return {
            ...rest,
            status: "ended",
            endReason: reason,
            ...(outcome ? { outcome } : {}),
            ...(durationSeconds === undefined ? {} : { durationSeconds }),
          };
        });
        if (input.wake === false || wakePending) return { call, card, opening };
        return { call, card, wakeId: await createCallWake(tx, call, reason) };
      }, THREAD_LOCK_TRANSACTION_OPTIONS),
    );
    if (!result) return;
    if ("recheck" in result) return this.recover(callId);
    await settleSession(this.deps.prisma, "telephony", callId);
    const { card, call } = result;
    if (card)
      void bestEffort(
        "notify a phone call card change",
        this.deps.events.notify(call.threadId, card.seq),
      );
    await this.signal(callId);
    if (result.opening) {
      await abortableDelay(PHONE_MEDIA_TAIL_MS);
      await this.wakeAfterMedia(callId, call.threadId);
    }
    if (result.wakeId) await this.wakeCallRun(call, result.wakeId);
  }

  /** The run that placed the call was stopped, so the call must not go on. */
  runStopped(callId: string): Promise<boolean> {
    return callRunStopped(this.deps.prisma, callId);
  }

  /** The media holder calls this after flushing and releasing its lease. Recovery covers a crash. */
  async wakeAfterMedia(callId: string, threadId: string): Promise<void> {
    const wake = await runAsSystem("wake after the call transcript is complete", () =>
      this.deps.prisma.$transaction(async (tx) => {
        // Serialize with a callback that saw the lease but has not committed yet.
        await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
        const call = await tx.phoneCall.findUnique({
          where: { id: callId, threadId, wakePending: true },
          select: {
            id: true,
            spaceId: true,
            botId: true,
            threadId: true,
            userId: true,
            runId: true,
            toLabel: true,
            endReason: true,
          },
        });
        if (!call?.endReason) return;
        if (await mediaPending(tx, callId)) {
          await this.deps.jobs.enqueueIn(
            tx,
            phoneCallWakeJob(callId, threadId, phoneCallRecoverAt()),
          );
          return;
        }
        // The update also waits for any final transcript append holding the call row lock.
        const claimed = await tx.phoneCall.updateMany({
          where: { id: callId, wakePending: true },
          data: { wakePending: false },
        });
        if (!claimed.count) return;
        await this.deps.jobs.cancelIn(tx, phoneCallWakeJobKey(callId));
        const wakeId = await createCallWake(tx, call, call.endReason);
        return wakeId ? { wakeId, spaceId: call.spaceId, userId: call.userId } : undefined;
      }, THREAD_LOCK_TRANSACTION_OPTIONS),
    );
    if (wake) await this.wakeCallRun(wake, wake.wakeId);
  }

  private wakeCallRun(tenant: { spaceId: string; userId: string }, runId: string) {
    return runAsTenant({ spaceId: tenant.spaceId, userId: tenant.userId }, () =>
      wakeRun(this.deps.jobs, runId),
    );
  }

  /** Tells the process holding the call to re-read it. */
  private async signal(callId: string): Promise<void> {
    if (this.deps.realtime) {
      await bestEffort(
        "signal a phone call",
        this.deps.realtime.publish(phoneCallTopic(callId), ""),
      );
    }
  }

  /** The user hangs up a call from its card. */
  async end(actor: PhoneCallActor, callId: string): Promise<void> {
    const call = await this.requestHangup(callId, { actor });
    if (call) void this.signal(callId);
    // When placement is still in flight, started() takes over and the backup remains armed.
    if (call?.externalId) await this.completeHangup(callId, call.externalId, "ended_by_user");
  }

  /** Persist intent and backup together before acknowledging an agent or contacting the provider. */
  async requestHangup(
    callId: string,
    input:
      | { actor: PhoneCallActor }
      | { lease: HeldLease; outcome?: string; reason?: "completed" | "failed" },
  ) {
    const endReason = "actor" in input ? "ended_by_user" : (input.reason ?? "completed");
    return runAsSystem("record a phone hangup", () =>
      this.deps.prisma.$transaction(async (tx) => {
        if ("lease" in input) {
          await tx.$queryRaw`SELECT id FROM phone_calls WHERE id = ${callId} FOR UPDATE`;
          await assertLeaseHeld(tx, { key: phoneCallLeaseKey(callId), fence: input.lease.fence });
          // A user may have requested hangup already. Keep their reason and the agent's summary.
          if (input.outcome) {
            await tx.phoneCall.updateMany({
              where: { id: callId, status: { not: "ended" }, outcome: null },
              data: { outcome: sliceWellFormed(input.outcome, 2000) },
            });
          }
        }
        const [call] = await tx.phoneCall.updateManyAndReturn({
          where: {
            id: callId,
            status: { not: "ended" },
            ...("actor" in input
              ? { userId: input.actor.userId, spaceId: input.actor.spaceId }
              : { userHangupPending: false, OR: [{ endReason: null }, { endReason }] }),
          },
          // An older API can clear endReason when its own hangup attempt fails.
          data: { endReason, userHangupPending: "actor" in input },
          select: { externalId: true },
        });
        if (call) {
          await this.deps.jobs.cancelIn(tx, phoneCallRecoverJobKey(callId));
          await this.deps.jobs.enqueueIn(
            tx,
            // Placement can take 30 seconds before the 15-second hangup attempt starts.
            phoneCallHangupJob(callId, new Date(Date.now() + (call.externalId ? 25_000 : 50_000))),
          );
        }
        return call;
      }),
    );
  }

  async completeHangup(
    callId: string,
    externalId: string,
    reason: "ended_by_user" | "completed" | "failed",
  ) {
    try {
      await hangUpProviderCall(this.deps.telephony, externalId);
      await this.finish(callId, { reason, endedAt: new Date() });
    } catch (error) {
      await this.retryHangup(callId);
      throw error;
    }
  }

  private retryHangup(callId: string) {
    return bestEffort(
      "retry a phone hangup",
      this.deps.jobs.enqueue(phoneCallHangupJob(callId, new Date())),
    );
  }

  async transcript(actor: PhoneCallActor, callId: string): Promise<PhoneCallTranscript> {
    const call = await runAsSystem("read the user's call", () =>
      this.deps.prisma.phoneCall.findFirst({
        where: { id: callId, userId: actor.userId, spaceId: actor.spaceId },
        select: { id: true, status: true, transcript: true },
      }),
    );
    if (!call) throw new ClientError("NOT_FOUND", "That call was not found.");
    return {
      callId: call.id,
      status: call.status as PhoneCallStatus,
      lines: readPhoneCallLines(call),
    };
  }

  /**
   * A call as its bot reads it: what it was for, how it went and what was said. Only the chat it
   * was placed from reads it, as with that chat's messages, so a call from a private chat stays
   * out of the shared one once the bot switches back.
   */
  async readForBot(run: Pick<PlaceCallRun, "userId" | "botId" | "threadId">, callId: string) {
    const call = z.uuid().safeParse(callId).success
      ? await runAsSystem("read a bot's call", () =>
          this.deps.prisma.phoneCall.findFirst({
            where: { id: callId, userId: run.userId, botId: run.botId, threadId: run.threadId },
            select: {
              id: true,
              toLabel: true,
              toNumber: true,
              goal: true,
              status: true,
              endReason: true,
              outcome: true,
              transcript: true,
              connectedAt: true,
              endedAt: true,
            },
          }),
        )
      : null;
    if (!call) return { error: "No call with that id." };
    return {
      callId: call.id,
      to: `${call.toLabel} (${call.toNumber})`,
      goal: call.goal,
      status: call.status,
      endReason: call.status === "ended" ? (call.endReason ?? undefined) : undefined,
      outcome: call.outcome ?? undefined,
      durationSeconds:
        call.connectedAt && call.endedAt
          ? Math.max(0, Math.round((call.endedAt.getTime() - call.connectedAt.getTime()) / 1000))
          : undefined,
      transcript: readPhoneCallLines(call).map((line) => `${line.speaker}: ${line.text}`),
    };
  }

  /** Passes the user's message to the AI on their live call. */
  async say(actor: PhoneCallActor, callId: string, text: string): Promise<void> {
    const call = await runAsSystem("find the user's live call", () =>
      this.deps.prisma.phoneCall.findFirst({
        where: { id: callId, userId: actor.userId, spaceId: actor.spaceId },
        select: { id: true, threadId: true, status: true, connectedAt: true },
      }),
    );
    if (!call) throw new ClientError("NOT_FOUND", "That call was not found.");
    if (call.status === "ended") throw new ClientError("CONFLICT", "The call has ended.");
    // The transcript clock starts at connection, even for guidance sent while ringing.
    const atMs = call.connectedAt ? Math.max(0, Date.now() - call.connectedAt.getTime()) : 0;
    const added = await this.addLines(call, [{ speaker: "user", text, atMs }], "user");
    // The call may have ended since it was read.
    if (!added) throw new ClientError("CONFLICT", "The call has ended or its transcript is full.");
    await this.signal(call.id);
  }

  /**
   * Renews a live call's credit hold near its end, or ends the call at its time limit when nothing
   * more can be funded. An ended call is charged its exact answered time.
   */
  async checkHold(callId: string): Promise<void> {
    const call = await runAsSystem("find a call to check its credit hold", () =>
      this.deps.prisma.phoneCall.findUnique({
        where: { id: callId },
        select: { status: true, externalId: true },
      }),
    );
    if (!call) return;
    if (call.status === "ended") {
      await settleSession(this.deps.prisma, "telephony", callId);
      return;
    }
    const time = await sessionTimeLeft(this.deps.prisma, "telephony", callId, this.hourMicros());
    if (!time) return;
    if (!time.usedUp) {
      await this.deps.jobs.enqueue(phoneCallHoldJob(callId, time.checkAt));
      await bestEffort("show a call's time limit", showPhoneCallTimeLimit(this.deps, callId));
      return;
    }
    // Recorded first, so a status callback racing the hangup keeps the reason.
    await runAsSystem("end a call at its credit limit", () =>
      this.deps.prisma.phoneCall.updateMany({
        where: { id: callId, status: { not: "ended" }, endReason: null },
        data: { endReason: "time_limit" },
      }),
    );
    if (call.externalId) await hangUpProviderCall(this.deps.telephony, call.externalId);
    await this.finish(callId, { reason: "time_limit", unplaced: !call.externalId });
  }

  /**
   * Gives a call whose holder stopped renewing to a live process, or settles it if the provider
   * says it is over. The token rotates, so the old holder's stream cannot come back.
   */
  async recover(callId: string, task: "recover" | "hangup" = "recover"): Promise<void> {
    const call = await runAsSystem("recover a phone call", () =>
      this.deps.prisma.phoneCall.findUnique({
        where: { id: callId },
        select: {
          id: true,
          threadId: true,
          status: true,
          externalId: true,
          userHangupPending: true,
          endReason: true,
        },
      }),
    );
    if (!call) return;
    if (call.status === "ended") {
      if (call.userHangupPending && call.externalId)
        await settleLateHangup(this.deps, callId, call.externalId);
      return this.wakeAfterMedia(callId, call.threadId);
    }
    // A hangup is still pending, including a call whose voice setup failed.
    const reason = call.userHangupPending ? "ended_by_user" : call.endReason;
    if (reason && REQUESTED_ENDS.has(reason)) {
      if (call.externalId) {
        await hangUpProviderCall(this.deps.telephony, call.externalId);
      }
      await this.finish(callId, {
        reason: reason as PhoneCallEndReason,
        unplaced: !call.externalId,
      });
      return;
    }
    // A previous release may have rolled back its hangup while this job was queued.
    if (task === "hangup") return;
    // A holder still renewing pushed this job forward; one that ran anyway leaves it alone.
    if (await mediaPending(this.deps.prisma, callId)) {
      await renewPhoneCallRecovery(this.deps, callId);
      return;
    }
    if (!call.externalId) {
      await this.finish(callId, { reason: "failed", unplaced: true });
      return;
    }
    const live = await this.deps.telephony.getCall(call.externalId, AbortSignal.timeout(15_000));
    if (!live) {
      await this.finish(callId, { reason: "completed" });
      return;
    }
    if (live.status !== "ringing" && live.status !== "answered") {
      await this.finish(callId, {
        reason: ENDED_BY[live.status],
        durationSeconds: live.durationSeconds,
      });
      return;
    }
    if (live.status === "ringing") {
      await renewPhoneCallRecovery(this.deps, callId);
      return;
    }
    const externalId = call.externalId;
    await recoverPhoneMedia(this.deps, callId, (lease) =>
      this.redirect(callId, externalId, { lease }),
    );
  }

  /** Points the call's audio back at this deployment under a fresh token. */
  async redirect(callId: string, externalId: string, holder: MediaHolder) {
    const token = randomBytes(32).toString("base64url");
    const rotated = await runAsSystem("rotate a call's media token", () =>
      this.deps.prisma.$transaction(async (tx) => {
        const result = await tx.phoneCall.updateMany({
          where: {
            id: callId,
            externalId,
            status: { not: "ended" },
            ...NO_PENDING_HANGUP,
          },
          data: { streamTokenHash: hashToken(token), handoverUntil: phoneCallRecoverAt() },
        });
        if (result.count) {
          await this.deps.jobs.enqueueIn(tx, phoneCallRecoverJob(callId, phoneCallRecoverAt()));
          await assertLeaseHeld(tx, { key: phoneCallLeaseKey(callId), fence: holder.lease.fence });
          holder.lease.signal.throwIfAborted();
          holder.stopped?.throwIfAborted();
        }
        return result.count;
      }),
    );
    if (!rotated || holder.stopped?.aborted) return false;
    await this.deps.telephony.redirectCall(
      externalId,
      { url: this.streamUrl(), parameters: { callId, token } },
      deadlineSignal(15_000, holder.lease.signal),
    );
    return true;
  }
}
