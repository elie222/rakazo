import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  JobPublisher,
  NotificationProvider,
  PhoneCallObservation,
  RealtimeFanout,
  TelephonyProvider,
} from "@rakazo/adapter-kit";
import { phoneCallRecoverJob, phoneCallRecoverJobKey } from "@rakazo/adapter-kit";
import type {
  MessageBlock,
  PhoneCallEndReason,
  PhoneCallLine,
  PhoneCallStatus,
  PhoneCallTranscript,
} from "@rakazo/contracts";
import { PhoneCallFact as PhoneCallFactSchema } from "@rakazo/contracts";
import { ClientError, callableNumber, displayPhoneNumber, sliceWellFormed } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  runAsSystem,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { z } from "zod";
import { advisoryLock } from "../locks/advisory-lock.js";
import { runLeaseFor } from "../runs/assembly/run-messages.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { phoneCallWakePrompt } from "../runs/wakeups/wakes.prompt.js";
import type { PhoneCallBlock } from "./phone-call-cards.js";
import {
  appendPhoneCallLines,
  changePhoneCallCard,
  phoneCallCardNonce,
  updatePhoneCallCard,
} from "./phone-call-cards.js";
import { readPhoneCallLines } from "./phone-call-readers.js";
import { phoneVoiceFailure } from "./phone-call-voice.js";

export const PHONE_CALL_ROUTES = {
  media: "/api/phone-calls/media",
  status: "/api/phone-calls/events",
  inbound: "/api/phone-calls/inbound",
} as const;

/** What a caller to one of the deployment's numbers hears. */
export const PHONE_LINE_INBOUND_MESSAGE =
  "This number only places calls for an assistant and cannot take calls. Goodbye.";

const RING_SECONDS = 45;
/** How long a holder's lease outlives its last renewal; the recover job waits a little longer. */
export const PHONE_CALL_LEASE_MS = 30_000;
const RECOVER_MARGIN_MS = 15_000;
const MAX_FACTS = 12;

export function phoneCallLeaseKey(callId: string): string {
  return `phone-call:${callId}`;
}

/** Topic a call's holder listens on for new user lines and hang-ups; the payload names nothing. */
export function phoneCallTopic(callId: string): string {
  return `phone-call:${callId}`;
}

export function phoneCallRecoverAt(now = Date.now()): Date {
  return new Date(now + PHONE_CALL_LEASE_MS + RECOVER_MARGIN_MS);
}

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

export const PlaceCallInput = z.object({
  to: z.string().trim().min(1).max(40),
  name: z.string().trim().min(1).max(80),
  goal: z.string().trim().min(1).max(600),
  facts: z.array(PhoneCallFactSchema).max(MAX_FACTS).default([]),
  /** A language name, such as "Spanish": it goes into the call agent's instructions. */
  language: z
    .string()
    .trim()
    .regex(/^[\p{L} -]{2,35}$/u)
    .optional(),
});
export type PlaceCallInput = z.infer<typeof PlaceCallInput>;

/** Who acts on a call from its card: its owner, in the Space it belongs to. */
export type PhoneCallActor = { userId: string; spaceId: string };

export type PlaceCallRun = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
};

/** The approved request, normalized: what the approval card shows is exactly what is called. */
export function canonicalPlaceCall(args: unknown): PlaceCallInput | { error: string } {
  const parsed = PlaceCallInput.safeParse(args);
  if (!parsed.success) {
    return { error: "place_call needs to, name, goal, and at most 12 facts as {label, value}." };
  }
  const number = callableNumber(parsed.data.to);
  if ("error" in number) return number;
  return { ...parsed.data, to: number.number };
}

/** Lines for the approval card: who is called, what for, and what it may say. */
export function placeCallCardSummary(
  input: PlaceCallInput,
  maxCallMinutes: number,
  newLine: boolean,
) {
  return {
    title: `Call ${input.name} at ${displayPhoneNumber(input.to)}?`,
    lines: [
      `Goal: ${input.goal}`,
      ...(input.language ? [`Speaks ${input.language}`] : []),
      ...input.facts.map((fact) => `May share ${fact.label}: ${fact.value}`),
      "Says it is an AI assistant calling for you. The call is transcribed.",
      `Hangs up after ${maxCallMinutes} minutes at most.`,
      ...(newLine ? ["Sets up a phone number for your calls."] : []),
    ],
    onceOnly: true,
  };
}

async function leaseLive(prisma: PrismaClient, key: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<unknown[]>`
    SELECT 1 FROM "leases" WHERE "key" = ${key} AND "expiresAt" > clock_timestamp()`;
  return rows.length > 0;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Whether `token` is the call's current media secret. */
export function phoneCallTokenMatches(token: string, storedHash: string): boolean {
  const given = Buffer.from(hashToken(token), "hex");
  const stored = Buffer.from(storedHash, "hex");
  return given.length === stored.length && timingSafeEqual(given, stored);
}

/** The call's id, derived from the approved tool call so a retried step finds the same call. */
function callIdFor(effectKey: string): string {
  const hex = createHash("sha256").update(`place_call:${effectKey}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const ENDED_BY: Record<
  Exclude<PhoneCallObservation["status"], "ringing" | "answered">,
  PhoneCallEndReason
> = {
  completed: "completed",
  busy: "busy",
  no_answer: "no_answer",
  failed: "failed",
  canceled: "failed",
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
    signal.throwIfAborted();
    try {
      await this.deps.checkVoice({ userId: run.userId, spaceId: run.spaceId }, signal);
    } catch (error) {
      signal.throwIfAborted();
      return { error: phoneVoiceFailure(error) };
    }
    signal.throwIfAborted();
    const lease = runLeaseFor(executor, run.id);
    const line = await this.lineFor(run, lease, signal);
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
    let placed: { externalId: string };
    try {
      if (!(await this.activeRun(run, lease)) || signal.aborted) {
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
    const owned = await this.activeRun(run, lease);
    if (!owned || signal.aborted) {
      // A worker that took the run over goes on with this call, so it stays up.
      if (!owned && (await this.runTakenOver(run)))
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

  /** Requeued, claimed or running under another lease: the worker that runs it replays the call. */
  private async runTakenOver(run: PlaceCallRun): Promise<boolean> {
    const current = await runAsSystem("check who runs the call", () =>
      this.deps.prisma.run.findUnique({ where: { id: run.id }, select: { status: true } }),
    );
    return ["queued", "leased", "running"].includes(current?.status ?? "");
  }

  private activeRun(
    run: PlaceCallRun,
    lease: ReturnType<typeof runLeaseFor>,
    client: Pick<PrismaClient, "run"> = this.deps.prisma,
  ) {
    return runAsSystem("verify the run still owns the call", () =>
      client.run.findFirst({
        where: {
          id: run.id,
          status: "running",
          ...(lease
            ? {
                leaseOwner: lease.owner,
                leaseFence: lease.fence,
                leaseExpiresAt: { gt: new Date() },
              }
            : {}),
        },
        select: { id: true },
      }),
    );
  }

  /** The user's line, bought on their first call. */
  private async lineFor(
    run: PlaceCallRun,
    lease: ReturnType<typeof runLeaseFor>,
    signal: AbortSignal,
  ): Promise<{ id: string; number: string } | { error: string }> {
    const where = { userId_provider: { userId: run.userId, provider: this.deps.providerId } };
    const existing = await runAsSystem("find a user's phone line", () =>
      this.deps.prisma.phoneLine.findUnique({ where, select: { id: true, number: true } }),
    );
    if (existing) return existing;
    const lines = await runAsSystem("count the deployment's phone lines", () =>
      this.deps.prisma.phoneLine.count({ where: { provider: this.deps.providerId } }),
    );
    if (lines >= this.deps.limits.maxNumbers) {
      return { error: "This deployment has no phone numbers left to give out." };
    }
    const active = await this.activeRun(run, lease);
    if (!active) return { error: "The call is no longer active." };
    signal.throwIfAborted();
    const bought = await this.deps.telephony
      .buyNumber({ voiceUrl: this.inboundUrl() }, AbortSignal.timeout(30_000))
      .catch((error: unknown) => {
        getLogger().warn("phone_call.buy_number_failed", { error });
        return undefined;
      });
    if (!bought) return { error: "A phone number could not be set up. Try again later." };
    const release = () =>
      this.deps.telephony
        .releaseNumber(bought.externalId, AbortSignal.timeout(30_000))
        .catch((releaseError: unknown) =>
          getLogger().error("phone_call.release_failed", { error: releaseError }),
        );
    try {
      const line = await runAsSystem("record a user's phone line", () =>
        this.deps.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM runs WHERE id = ${run.id} FOR SHARE`;
          if (!(await this.activeRun(run, lease, tx)) || signal.aborted) return null;
          const saved = await tx.phoneLine.create({
            data: {
              spaceId: run.spaceId,
              userId: run.userId,
              provider: this.deps.providerId,
              externalId: bought.externalId,
              number: bought.number,
            },
            select: { id: true, number: true },
          });
          signal.throwIfAborted();
          return saved;
        }),
      );
      if (line) return line;
    } catch (error) {
      // Another call bought one first: keep theirs and give this number back.
      await release();
      const raced = await runAsSystem("find a user's phone line", () =>
        this.deps.prisma.phoneLine.findUnique({ where, select: { id: true, number: true } }),
      );
      if (raced) return raced;
      throw error;
    }
    await release();
    return { error: "The call is no longer active." };
  }

  /**
   * Records the provider's id for the call. The media stream can start before the placing
   * process saves it, so whichever comes first does.
   */
  async started(callId: string, externalId: string): Promise<void> {
    const call = await runAsSystem("record the provider's call id", async () => {
      await this.deps.prisma.phoneCall.updateMany({
        where: { id: callId, externalId: null },
        data: { externalId },
      });
      return this.deps.prisma.phoneCall.findUnique({
        where: { id: callId },
        select: { status: true },
      });
    });
    // The user ended it before the provider answered the request, so nothing hung it up.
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

  /** Moves a live call between connected and on hold, on its row and its card. */
  async setStatus(
    call: { id: string; threadId: string },
    status: "connected" | "on_hold",
  ): Promise<void> {
    await runAsSystem("update a call's status", () =>
      this.deps.prisma.phoneCall.updateMany({
        where: { id: call.id, status: { not: "ended" } },
        data: { status },
      }),
    );
    await updatePhoneCallCard(this.deps, call, (block) =>
      block.status === status ? null : { ...block, status },
    );
  }

  /**
   * The far end answered. Only a dialing call moves, so a late answered status never undoes a
   * hold the call agent has already entered.
   */
  async answered(call: { id: string; threadId: string }, at = new Date()): Promise<void> {
    const moved = await runAsSystem("mark a call answered", () =>
      this.deps.prisma.phoneCall.updateMany({
        where: { id: call.id, status: "dialing" },
        data: { status: "connected", connectedAt: at },
      }),
    );
    if (!moved.count) return;
    await updatePhoneCallCard(this.deps, call, (block) =>
      block.status === "dialing" ? { ...block, status: "connected" } : null,
    );
  }

  /** Records transcript lines, refreshes the card's count, and returns how many fit. */
  async addLines(
    call: { id: string; threadId: string },
    lines: PhoneCallLine[],
    liveOnly = false,
  ): Promise<number> {
    const { length, added } = await runAsSystem("record call transcript lines", () =>
      this.deps.prisma.$transaction((tx) => appendPhoneCallLines(tx, call.id, lines, liveOnly)),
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
      /** False when the bot already learns the result some other way. */
      wake?: boolean;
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
            status: true,
            endReason: true,
            outcome: true,
            connectedAt: true,
            maxSeconds: true,
          },
        });
        if (!call || call.status === "ended") return null;
        const given = input.outcome && sliceWellFormed(input.outcome, 2000);
        const outcome = given || call.outcome || undefined;
        const durationSeconds =
          input.durationSeconds ??
          (call.connectedAt
            ? Math.round((Date.now() - call.connectedAt.getTime()) / 1000)
            : undefined);
        // The provider reports a call it cut at the limit as completed.
        const cut = input.reason === "completed" && (durationSeconds ?? 0) >= call.maxSeconds - 5;
        const reason =
          (call.endReason as PhoneCallEndReason | null) ?? (cut ? "time_limit" : input.reason);
        await tx.phoneCall.update({
          where: { id: callId },
          data: {
            status: "ended",
            endReason: reason,
            outcome: outcome ?? null,
            endedAt: new Date(),
          },
        });
        await this.deps.jobs.cancelIn(tx, phoneCallRecoverJobKey(callId));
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
        if (input.wake === false || (await placingRunStopped(tx, call.runId)))
          return { call, card };
        const clientNonce = `phone-call-wake:${callId}`;
        const task = await tx.task.create({
          data: {
            spaceId: call.spaceId,
            botId: call.botId,
            threadId: call.threadId,
            userId: call.userId,
            prompt: phoneCallWakePrompt(callId, call.toLabel, reason),
            status: "queued",
          },
        });
        const wake = await tx.run.create({
          data: {
            spaceId: call.spaceId,
            botId: call.botId,
            threadId: call.threadId,
            userId: call.userId,
            taskId: task.id,
            status: "queued",
            trigger: "phone_call",
            clientNonce,
          },
          select: { id: true },
        });
        return { call, card, wakeId: wake.id };
      }, THREAD_LOCK_TRANSACTION_OPTIONS),
    );
    if (!result) return;
    if (result.card) {
      await bestEffort(
        "notify a phone call card change",
        this.deps.events.notify(result.call.threadId, result.card.seq),
      );
    }
    await this.signal(callId);
    if (result.wakeId) await wakeRun(this.deps.jobs, result.wakeId);
  }

  /** The run that placed the call was stopped, so the call must not go on. */
  async runStopped(callId: string): Promise<boolean> {
    return runAsSystem("check the run that placed a call", () =>
      this.deps.prisma.$transaction(async (tx) => {
        const call = await tx.phoneCall.findUnique({
          where: { id: callId },
          select: { runId: true },
        });
        return Boolean(call && (await placingRunStopped(tx, call.runId)));
      }),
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
    const call = await runAsSystem("find the user's call", () =>
      this.deps.prisma.phoneCall.updateMany({
        where: {
          id: callId,
          userId: actor.userId,
          spaceId: actor.spaceId,
          status: { not: "ended" },
        },
        data: { endReason: "ended_by_user" },
      }),
    );
    if (!call.count) return;
    const row = await runAsSystem("find the user's call", () =>
      this.deps.prisma.phoneCall.findUnique({
        where: { id: callId },
        select: { externalId: true },
      }),
    );
    // A failed hang-up throws with the call still live, so the user can end it again; until
    // then it is not marked as theirs.
    if (row?.externalId) {
      const externalId = row.externalId;
      await this.deps.telephony
        .hangUp(externalId, AbortSignal.timeout(15_000))
        .catch(async (error: unknown) => {
          await runAsSystem("undo a failed end", () =>
            this.deps.prisma.phoneCall.updateMany({
              where: { id: callId, status: { not: "ended" }, endReason: "ended_by_user" },
              data: { endReason: null },
            }),
          );
          throw error;
        });
    }
    // The provider's completed status settles it too; this covers a call that never dialed.
    await this.finish(callId, { reason: "ended_by_user" });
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
      endReason: call.endReason ?? undefined,
      outcome: call.outcome ?? undefined,
      durationSeconds:
        call.connectedAt && call.endedAt
          ? Math.round((call.endedAt.getTime() - call.connectedAt.getTime()) / 1000)
          : undefined,
      transcript: readPhoneCallLines(call).map((line) => `${line.speaker}: ${line.text}`),
    };
  }

  /** Keeps the call agent's summary before the line drops, whichever end settles the call. */
  async saveOutcome(callId: string, outcome: string): Promise<void> {
    await runAsSystem("save a call's outcome", () =>
      this.deps.prisma.phoneCall.updateMany({
        where: { id: callId, status: { not: "ended" } },
        data: { outcome: sliceWellFormed(outcome, 2000) },
      }),
    );
  }

  /** Passes the user's message to the AI on their live call. */
  async say(actor: PhoneCallActor, callId: string, text: string): Promise<void> {
    const call = await runAsSystem("find the user's live call", () =>
      this.deps.prisma.phoneCall.findFirst({
        where: { id: callId, userId: actor.userId, spaceId: actor.spaceId },
        select: { id: true, threadId: true, status: true, connectedAt: true, createdAt: true },
      }),
    );
    if (!call) throw new ClientError("NOT_FOUND", "That call was not found.");
    if (call.status === "ended") throw new ClientError("CONFLICT", "The call has ended.");
    const startedAt = (call.connectedAt ?? call.createdAt).getTime();
    const added = await this.addLines(
      call,
      [{ speaker: "user", text, atMs: Math.max(0, Date.now() - startedAt) }],
      true,
    );
    // The call may have ended since it was read.
    if (!added) throw new ClientError("CONFLICT", "The call has ended or its transcript is full.");
    await this.signal(call.id);
  }

  /**
   * Gives a call whose holder stopped renewing to a live process, or settles it if the provider
   * says it is over. The token rotates, so the old holder's stream cannot come back.
   */
  async recover(callId: string): Promise<void> {
    const call = await runAsSystem("recover a phone call", () =>
      this.deps.prisma.phoneCall.findUnique({
        where: { id: callId },
        select: { id: true, status: true, externalId: true, endReason: true },
      }),
    );
    if (!call || call.status === "ended") return;
    // The user ended it, but the process hanging up stopped first: finish the hang-up.
    if (call.endReason === "ended_by_user") {
      if (call.externalId) {
        await this.deps.telephony.hangUp(call.externalId, AbortSignal.timeout(15_000));
      }
      await this.finish(callId, { reason: "ended_by_user" });
      return;
    }
    // A holder still renewing pushed this job forward; one that ran anyway leaves it alone.
    if (await leaseLive(this.deps.prisma, phoneCallLeaseKey(callId))) {
      await this.deps.jobs.enqueue(phoneCallRecoverJob(callId, phoneCallRecoverAt()));
      return;
    }
    if (!call.externalId) {
      await this.finish(callId, { reason: "failed" });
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
      await this.deps.jobs.enqueue(phoneCallRecoverJob(callId, phoneCallRecoverAt()));
      return;
    }
    await this.redirect(callId, call.externalId);
  }

  /** Points the call's audio back at this deployment under a fresh token. */
  async redirect(callId: string, externalId: string): Promise<void> {
    const token = randomBytes(32).toString("base64url");
    await runAsSystem("rotate a call's media token", () =>
      this.deps.prisma.phoneCall.update({
        where: { id: callId },
        data: { streamTokenHash: hashToken(token) },
      }),
    );
    await this.deps.jobs.enqueue(phoneCallRecoverJob(callId, phoneCallRecoverAt()));
    await this.deps.telephony.redirectCall(
      externalId,
      { url: this.streamUrl(), parameters: { callId, token } },
      AbortSignal.timeout(15_000),
    );
  }
}

/**
 * A stop ends the work a wake would report to. The share lock holds off a stop until the caller
 * commits, so a stop that lands meanwhile still sees the call settled.
 */
async function placingRunStopped(
  tx: Pick<PrismaClient, "$queryRaw">,
  runId: string,
): Promise<boolean> {
  const [run] = await tx.$queryRaw<{ status: string }[]>`
    SELECT status FROM runs WHERE id = ${runId} FOR SHARE`;
  return run?.status === "cancelled";
}
