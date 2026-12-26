import { randomBytes } from "node:crypto";
import type { PhoneJoinReply, PhoneJoinStep } from "@rakazo/adapter-kit";
import { ClientError, callableNumber } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { runAsSystem, THREAD_LOCK_TRANSACTION_OPTIONS } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { USER_JOINED_NOTE, USER_MISSED_NOTE } from "./call-agent.prompt.js";
import type { PhoneCallBlock } from "./phone-call-cards.js";
import { appendPhoneCallLines, changePhoneCallCard } from "./phone-call-cards.js";
import { hashToken } from "./phone-call-identity.js";
import { renewPhoneCallRecovery, TAKEN_OVER } from "./phone-call-recovery.js";
import type { PhoneCallActor, PhoneCallService } from "./phone-call-service.js";
import { NO_PENDING_HANGUP, PHONE_CALL_ROUTES } from "./phone-call-service.js";

const INTRODUCTION = "Please hold while I connect you with the person this call is for.";
const RETURN = "They could not join the call. The assistant is back on the line. Please go ahead.";
const JOIN_PROMPT = "Your assistant has a phone call for you to join. Press 1 to join.";

type TakeoverCall = { id: string; threadId: string; connectedAt: Date | null };

/**
 * Where the provider reports each step of a takeover. It signs the whole URL, so the call and the
 * status to go back to can be trusted.
 */
export function phoneTakeoverUrl(
  { deps }: PhoneCallService,
  callId: string,
  onHold: boolean,
): string {
  const url = new URL(PHONE_CALL_ROUTES.takeOver, deps.publicOrigin);
  url.searchParams.set("call", callId);
  if (onHold) url.searchParams.set("hold", "1");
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
  const call = await runAsSystem("find the call to take over", () =>
    service.deps.prisma.phoneCall.findFirst({
      where: { id: callId, userId: actor.userId, spaceId: actor.spaceId },
      select: {
        id: true,
        threadId: true,
        status: true,
        externalId: true,
        connectedAt: true,
        line: { select: { number: true } },
      },
    }),
  );
  if (!call) throw new ClientError("NOT_FOUND", "That call was not found.");
  const { status, externalId, line } = call;
  const live = status === "connected" || status === "on_hold";
  if (
    !live ||
    !externalId ||
    !line ||
    // Matching the status just read lets only one of two taps ring the phone.
    !(await change(service, call, { status }, { status: "ringing_user" }, { takeover: "ringing" }))
  )
    throw new ClientError("CONFLICT", "This call cannot be taken over right now.");
  try {
    await service.telephony.ringUser(
      externalId,
      {
        from: line.number,
        to: to.number,
        introduction: INTRODUCTION,
        stepUrl: phoneTakeoverUrl(service, callId, status === "on_hold"),
      },
      AbortSignal.timeout(15_000),
    );
  } catch (error) {
    getLogger().warn("phone_call.takeover_failed", { callId, error });
    await change(
      service,
      call,
      { status: "ringing_user" },
      { status },
      { status, takeover: undefined },
    );
    throw new ClientError(
      "CONFLICT",
      "Your phone could not be called. The AI is still on the call. Try again.",
    );
  }
}

/** Answers the provider at each step of ringing the user. */
export async function phoneTakeoverStep(
  service: PhoneCallService,
  callId: string,
  step: PhoneJoinStep,
  onHold: boolean,
): Promise<PhoneJoinReply> {
  if (step === "answered") return { ask: JOIN_PROMPT };
  const call = await runAsSystem("find a call being taken over", () =>
    service.deps.prisma.phoneCall.findUnique({
      where: { id: callId },
      select: { id: true, threadId: true, connectedAt: true },
    }),
  );
  if (!call) return "hang_up";
  if (step === "accepted") {
    const joined = await change(
      service,
      call,
      { status: { in: TAKEN_OVER } },
      { status: "with_user" },
      { takeover: "joined" },
      USER_JOINED_NOTE,
    );
    return joined ? "join" : "hang_up";
  }
  // Only a key press joins them. The provider reports voicemail as an answered call too.
  const token = randomBytes(32).toString("base64url");
  const status = onHold ? "on_hold" : "connected";
  const resumed = await change(
    service,
    call,
    { status: { notIn: ["ended", "with_user"] } },
    { status, streamTokenHash: hashToken(token) },
    { status, takeover: undefined },
    USER_MISSED_NOTE,
  );
  if (!resumed) return "hang_up";
  // The recover job must not redirect the call before the new stream starts.
  await renewPhoneCallRecovery(service.deps, callId);
  return { say: RETURN, url: service.streamUrl(), parameters: { callId, token } };
}

/** Moves the call and its card together. Returns false when the call was no longer in `from`. */
async function change(
  { deps }: PhoneCallService,
  call: TakeoverCall,
  from: Pick<Prisma.PhoneCallWhereInput, "status">,
  data: Prisma.PhoneCallUpdateManyMutationInput,
  card: Pick<PhoneCallBlock, "takeover"> & { status?: PhoneCallBlock["status"] },
  note?: string,
): Promise<boolean> {
  const changed = await runAsSystem("change who is on a phone call", () =>
    deps.prisma.$transaction(async (tx) => {
      // Thread before call, as finishing a call takes them.
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${call.threadId} FOR UPDATE`;
      const moved = await tx.phoneCall.updateMany({
        where: { id: call.id, ...from, ...NO_PENDING_HANGUP },
        data,
      });
      if (!moved.count) return false as const;
      const atMs = call.connectedAt ? Math.max(0, Date.now() - call.connectedAt.getTime()) : 0;
      const { length } = await appendPhoneCallLines(
        tx,
        call.id,
        note ? [{ speaker: "note", text: note, atMs }] : [],
        "user",
      );
      return changePhoneCallCard(tx, call, (block) => ({
        ...block,
        status: "connected",
        ...card,
        lines: Math.max(block.lines, length),
      }));
    }, THREAD_LOCK_TRANSACTION_OPTIONS),
  );
  if (changed)
    void bestEffort(
      "notify a phone call card change",
      deps.events.notify(call.threadId, changed.seq),
    );
  return changed !== false;
}
