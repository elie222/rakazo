import { ORPCError } from "@orpc/server";
import { loadUserIncomingCalls } from "@rakazo/adapters";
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
