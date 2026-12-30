import { ORPCError } from "@orpc/server";
import {
  incomingCallThreadWhere,
  loadUserIncomingCalls,
  settleCallRequest,
} from "@rakazo/adapters";
import { callRequestClientNonce } from "@rakazo/core";
import { runAsSystem } from "@rakazo/db";
import type { RouterContext } from "../routes/context.js";
import { HEARTBEAT, withHeartbeats } from "../routes/shared.js";

export function incomingCallStream({ authed, deps }: RouterContext) {
  return authed.notifications.subscribeCalls.handler(async function* ({ context }) {
    const { followIncomingCalls } = deps.events;
    if (!deps.env?.phoneCallsEnabled || !followIncomingCalls) throw new ORPCError("NOT_FOUND");
    const { userId } = context.actor;
    const signals = withHeartbeats(context, (signal) => followIncomingCalls(userId, signal));
    for await (const next of signals) {
      yield next === HEARTBEAT
        ? { type: "heartbeat" as const }
        : {
            type: "incoming.calls" as const,
            payload: {
              calls: await loadUserIncomingCalls(deps.prisma, userId),
            },
          };
    }
  });
}

/** Declines a ringing call for its owner, from any Space or a locked device. */
export function declineIncomingCall({ authed, deps }: RouterContext) {
  return authed.notifications.declineIncomingCall.handler(async ({ context, input }) => {
    if (!deps.env?.phoneCallsEnabled) throw new ORPCError("NOT_FOUND");
    // A locked device has only the call id, and may be viewing a different Space.
    const settled = await runAsSystem(
      "decline the signed-in call owner's incoming call",
      async () => {
        const message = await deps.prisma.message.findFirst({
          where: {
            clientNonce: callRequestClientNonce(input.callId),
            role: "bot",
            thread: incomingCallThreadWhere(context.actor.userId),
          },
          select: { threadId: true },
        });
        if (!message) throw new ORPCError("NOT_FOUND");
        return settleCallRequest(deps, {
          threadId: message.threadId,
          userId: context.actor.userId,
          callId: input.callId,
          from: ["ringing"],
          status: "declined",
        });
      },
    );
    if (settled?.status !== "declined") throw new ORPCError("CONFLICT");
    return { ok: true as const };
  });
}
