import { randomUUID } from "node:crypto";
import type {
  BackgroundJobPayloads,
  PhoneJoinReply,
  PhoneJoinStep,
  PhoneStreamTarget,
} from "@rakazo/adapter-kit";
import {
  phoneCallRecoverJob,
  phoneCallRecoverJobKey,
  phoneCallTakeoverJob,
} from "@rakazo/adapter-kit";
import { PHONE_CALL_MAX_RINGS } from "@rakazo/contracts";
import { ClientError, callableNumber, errorStatus } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { USER_JOINED_NOTE, USER_MISSED_NOTE } from "./call-agent.prompt.js";
import type { PhoneCallBlock } from "./phone-call-cards.js";
import { NO_PENDING_HANGUP, transitionPhoneCall, updatePhoneCallCard } from "./phone-call-cards.js";
import { callToken, hashToken } from "./phone-call-identity.js";
import {
  hangUpProviderCall,
  PHONE_CALL_RECOVERY_MS,
  phoneCallRecoverAt,
  redirectProviderCall,
} from "./phone-call-recovery.js";
import type { PhoneCallActor, PhoneCallService } from "./phone-call-service.js";
import { PHONE_CALL_ROUTES } from "./phone-call-service.js";
import { takeoverLine } from "./phone-call-takeover-lines.js";

const NOT_NOW = "This call cannot be taken over right now. Try again in a moment.";
/** Longer than any ring: the introduction, 30 seconds of ringing and the prompt to press a key. */
const RING_MS = 90_000;
/** Ringing the phone and, if that fails, bringing the AI back fit in one request of the app. */
const PROVIDER_MS = 8_000;
/** By then the request to ring is over, so a ring still unconfirmed lost its process. */
const REQUEST_MS = 2 * PROVIDER_MS;

/** Where the provider reports each step of a ring. It signs the whole URL, so it can be trusted. */
export function phoneTakeoverUrl({ deps }: PhoneCallService, callId: string, ring: string): string {
  const url = new URL(PHONE_CALL_ROUTES.takeOver, deps.publicOrigin);
  url.searchParams.set("call", callId);
  url.searchParams.set("ring", ring);
  return url.href;
}

/** The user takes over a call from its card: their phone rings and the call agent leaves. */
export async function takeOverPhoneCall(
  service: PhoneCallService,
  actor: PhoneCallActor,
  callId: string,
  phone: string,
): Promise<void> {
  const to = callableNumber(phone);
  if ("error" in to) throw new ClientError("BAD_REQUEST", to.error);
  const call = await findOwnCall(service, actor, callId);
  const { status, streamTokenHash, externalId, line } = call;
  if (status === "ended") throw new ClientError("CONFLICT", "The call has ended.");
  if ((status !== "connected" && status !== "on_hold") || !externalId || !line)
    throw new ClientError("CONFLICT", NOT_NOW);
  const { jobs } = service.deps;
  // Names this ring and the status to go back to. It fills `streamTokenHash` until the ring ends,
  // so no media stream opens meanwhile and the steps of an earlier ring no longer match.
  const ring = `${status}.${randomUUID()}`;
  const watch = { callId, ring, externalId };
  const started = await transitionPhoneCall(service.deps, call, {
    // Matching what was just read lets only one of two taps ring the phone. A process moving the
    // AI's audio to a new stream would replace the ring, so that finishes first.
    from: {
      status,
      streamTokenHash,
      OR: [{ handoverUntil: null }, { handoverUntil: { lte: new Date() } }],
    },
    data: { status: "ringing_user", streamTokenHash: ring },
    card: (block) => ({ ...countRing(block), status, ownerUserId: actor.userId }),
    alongside: async (tx, shown) => {
      // Rings are counted on the card, so none starts once clearing the chat removed it.
      if (!shown) throw new ClientError("CONFLICT", NOT_NOW);
      await jobs.cancelIn(tx, phoneCallRecoverJobKey(callId));
      await jobs.enqueueIn(tx, phoneCallTakeoverJob(watch, new Date(Date.now() + REQUEST_MS)));
    },
  });
  if (!started) throw new ClientError("CONFLICT", NOT_NOW);
  try {
    await service.telephony.ringUser(
      externalId,
      {
        from: line.number,
        to: to.number,
        introduction: takeoverLine("hold", farLanguage(call)),
        stepUrl: phoneTakeoverUrl(service, callId, ring),
      },
      AbortSignal.timeout(PROVIDER_MS),
    );
    await bestEffort("give a ring its time", watchRing(service, watch, RING_MS));
  } catch (error) {
    getLogger().warn("phone_call.takeover_failed", { callId, error });
    if ((errorStatus(error) ?? 500) < 500) {
      const refunded = await transitionPhoneCall(service.deps, call, {
        from: { status: "ringing_user", streamTokenHash: ring },
        data: { status, streamTokenHash },
        card: (block) => ({
          status,
          takeover: undefined,
          ...refundRing(block),
        }),
        // The process with the AI may have stopped during the request. A worker looks at once, so
        // neither the app's request nor this process has to last until the AI is back.
        alongside: (tx) => jobs.enqueueIn(tx, phoneCallRecoverJob(callId, new Date())),
      });
      if (!refunded)
        await updatePhoneCallCard(
          service.deps,
          call,
          (block) => ({ ...block, ...refundRing(block) }),
          true,
        );
    } else {
      // Without a clear refusal the phone may ring all the same, so the ring counts.
      const ended = await bestEffort(
        "end a ring that failed to start",
        endRing(service, watch, "unreachable"),
      );
      // They joined, stopped it or hung up meanwhile.
      if (ended === false) return;
    }
    const live = await findCall(service, { id: callId, status: { not: "ended" } });
    throw new ClientError(
      "CONFLICT",
      live
        ? "Your phone could not be called. The AI is still on the call. Try again."
        : "The call has ended.",
    );
  }
}

function refundRing({ takeoverRings = 1 }: PhoneCallBlock) {
  return { takeoverRings: takeoverRings - 1 };
}

function countRing({ takeoverRings = 0 }: PhoneCallBlock): Partial<PhoneCallBlock> {
  if (takeoverRings >= PHONE_CALL_MAX_RINGS)
    throw new ClientError(
      "CONFLICT",
      "Your phone was already called three times. The AI is still on the call.",
    );
  return { takeover: "ringing", takeoverRings: takeoverRings + 1 };
}

/** The user stops their phone from ringing, for example because they gave a wrong number. */
export async function stopRingingUser(
  service: PhoneCallService,
  actor: PhoneCallActor,
  callId: string,
): Promise<void> {
  const { externalId, streamTokenHash: ring } = await findOwnCall(service, actor, callId);
  if (!externalId || !(await endRing(service, { callId, ring, externalId }, "stopped")))
    throw new ClientError("CONFLICT", "Your phone is not ringing.");
}

/** Answers the provider at each step of ringing the user. */
export async function phoneTakeoverStep(
  service: PhoneCallService,
  callId: string,
  step: PhoneJoinStep,
  ring: string,
): Promise<PhoneJoinReply> {
  if (step === "finished" || step === "unreachable") {
    const back = await closeRing(service, callId, ring, step === "finished" ? "missed" : step);
    if (back) return back;
    const now = await findCall(service, {
      id: callId,
      status: { not: "ended" },
      ...NO_PENDING_HANGUP,
    });
    // The user was on the call and hung up, or the call is ending.
    if (!now || now.streamTokenHash === ring) return "hang_up";
    // An old ring must not end the call: the AI is back, or a newer ring redirects the call.
    return now.streamTokenHash === hashToken(callToken(callId))
      ? returnStream(service, now)
      : "wait";
  }
  const call = await findCall(service, { id: callId, streamTokenHash: ring });
  if (!call) return "hang_up";
  if (step === "answered")
    return call.status === "ringing_user"
      ? { ask: takeoverLine("join", call.user.locale) }
      : "hang_up";
  const joined = await transitionPhoneCall(service.deps, call, {
    from: { status: "ringing_user", streamTokenHash: ring },
    data: { status: "with_user" },
    card: () => ({ takeover: "joined" }),
    note: USER_JOINED_NOTE,
  });
  if (joined) return "join";
  const alreadyJoined = await findCall(service, {
    id: callId,
    status: "with_user",
    streamTokenHash: ring,
    ...NO_PENDING_HANGUP,
  });
  return alreadyJoined ? "join" : "hang_up";
}

/** Where the AI comes back to the call, which the far end hears first. */
function returnStream(service: PhoneCallService, call: TakeoverCall): PhoneStreamTarget {
  return {
    say: takeoverLine("back", farLanguage(call)),
    url: service.streamUrl(),
    parameters: { callId: call.id, token: callToken(call.id) },
  };
}

/**
 * Gives the call of an open ring back to the AI. Undefined when the ring was not open. Nobody can
 * take over again before `handoverUntil`.
 */
async function closeRing(
  service: PhoneCallService,
  callId: string,
  ring: string,
  takeover: "missed" | "unreachable" | "stopped",
  handoverUntil?: Date,
): Promise<PhoneStreamTarget | undefined> {
  const call = await findCall(service, { id: callId, streamTokenHash: ring });
  if (!call) return undefined;
  const status = ring.startsWith("on_hold.") ? "on_hold" : "connected";
  // Only a key press joins them. The provider reports voicemail as an answered call too.
  const closed = await transitionPhoneCall(service.deps, call, {
    from: { status: "ringing_user", streamTokenHash: ring },
    data: { status, streamTokenHash: hashToken(callToken(callId)), handoverUntil },
    card: () => ({ status, takeover }),
    note: USER_MISSED_NOTE,
    alongside: (tx) =>
      service.deps.jobs.enqueueIn(tx, phoneCallRecoverJob(callId, phoneCallRecoverAt())),
  });
  return closed ? returnStream(service, call) : undefined;
}

/** Closes an open ring and points the call at the AI. False when the ring was not open. */
async function endRing(
  service: PhoneCallService,
  { callId, ring, externalId }: BackgroundJobPayloads["phone_call.takeover"],
  takeover: "missed" | "unreachable" | "stopped",
): Promise<boolean> {
  // A new ring must not reach the provider before this request, which would cut it off. If this
  // process dies, the block runs out before the recover job looks.
  const handoverUntil = new Date(Date.now() + REQUEST_MS);
  const back = await closeRing(service, callId, ring, takeover, handoverUntil);
  if (!back) return false;
  try {
    const signal = AbortSignal.timeout(PROVIDER_MS);
    await redirectProviderCall(service.deps, externalId, back, signal);
  } finally {
    await bestEffort(
      "allow a takeover again",
      runAsSystem("allow a takeover again", () =>
        service.deps.prisma.phoneCall.updateMany({
          where: { id: callId, handoverUntil },
          data: { handoverUntil: null },
        }),
      ),
    );
  }
  return true;
}

/**
 * Stands in for the recover job while no process holds the call's audio: ends a ring nobody
 * reported on, then watches the call for as long as the user is on it.
 */
export async function watchPhoneTakeover(
  service: PhoneCallService,
  watch: BackgroundJobPayloads["phone_call.takeover"],
): Promise<void> {
  const { callId, ring, externalId } = watch;
  const call = await findCall(service, { id: callId });
  // Deleted with its bot, thread, user or Space.
  if (!call) return hangUpProviderCall(service.telephony, externalId);
  if (call.streamTokenHash !== ring || call.status === "ended") return;
  // A killed worker keeps this job locked for longer than the call stays open.
  await watchRing(service, watch, PHONE_CALL_RECOVERY_MS);
  await bestEffort("settle a call the provider already ended", service.recover(callId));
  await endRing(service, watch, "missed");
}

/** Looks at the ring again later, unless the call moved on: its job may belong to a newer ring. */
async function watchRing(
  { deps: { prisma, jobs } }: PhoneCallService,
  watch: BackgroundJobPayloads["phone_call.takeover"],
  delayMs: number,
): Promise<void> {
  await runAsSystem("keep watching a takeover", () =>
    prisma.$transaction(async (tx) => {
      const current = await tx.$queryRaw<unknown[]>`
        SELECT id FROM phone_calls WHERE id = ${watch.callId} AND "streamTokenHash" = ${watch.ring}
        AND status <> 'ended' FOR UPDATE`;
      if (current.length)
        await jobs.enqueueIn(tx, phoneCallTakeoverJob(watch, new Date(Date.now() + delayMs)));
    }),
  );
}

type TakeoverCall = NonNullable<Awaited<ReturnType<typeof findCall>>>;

function findCall({ deps }: PhoneCallService, where: Prisma.PhoneCallWhereInput) {
  return runAsSystem("find a call to take over", () =>
    deps.prisma.phoneCall.findFirst({
      where,
      select: {
        id: true,
        threadId: true,
        status: true,
        streamTokenHash: true,
        externalId: true,
        connectedAt: true,
        language: true,
        line: { select: { number: true } },
        user: { select: { locale: true } },
      },
    }),
  );
}

async function findOwnCall(
  service: PhoneCallService,
  { userId, spaceId }: PhoneCallActor,
  id: string,
): Promise<TakeoverCall> {
  const call = await findCall(service, { id, userId, spaceId });
  if (!call) throw new ClientError("NOT_FOUND", "That call was not found.");
  return call;
}

/** A call stores a language only when it is not the user's own. */
function farLanguage({ language, user }: TakeoverCall): string | null {
  return language ?? user.locale;
}
