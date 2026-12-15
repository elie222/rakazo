import { once } from "node:events";
import { ORPCError } from "@orpc/server";
import { loadUserIncomingCalls } from "@rakazo/adapters";
import type { RouterContext } from "../routes/context.js";
import { HEARTBEAT, withHeartbeats } from "../routes/shared.js";

export function incomingCallStream({ authed, deps }: RouterContext) {
  return authed.notifications.subscribeCalls.handler(async function* ({ context }) {
    const { followIncomingCalls } = deps.events;
    if (!deps.env?.phoneCallsEnabled || !followIncomingCalls) throw new ORPCError("NOT_FOUND");
    const { userId } = context.actor;
    // Clear the ringing state while paused. Keep only the heartbeat and session
    // recheck alive so a resume reconnects without exposing call activity.
    const signals = withHeartbeats(context, async function* (signal) {
      if (!context.spacePaused) return yield* followIncomingCalls(userId, signal);
      yield;
      if (!signal.aborted) await once(signal, "abort");
    });
    for await (const next of signals) {
      yield next === HEARTBEAT
        ? { type: "heartbeat" as const }
        : {
            type: "incoming.calls" as const,
            payload: {
              calls: context.spacePaused ? [] : await loadUserIncomingCalls(deps.prisma, userId),
            },
          };
    }
  });
}
