import type { FleetCardSummary } from "../../approvals/approval-ask.js";
import type { PlaceCallInput } from "../../phone-calls/phone-call-service.js";
import { canonicalPlaceCall, placeCallCardSummary } from "../../phone-calls/phone-call-service.js";
import type { RunContext } from "../assembly/run-context.js";
import { refusal } from "../turn/tool-refusal.js";
import type { ToolHandlers } from "./run-tool-gate.js";

/** Normalizes a call before its approval card, so the card shows exactly what is dialed. */
export async function preparePlaceCall(
  ctx: RunContext,
  args: Record<string, unknown>,
): Promise<{ args: PlaceCallInput; summary: FleetCardSummary } | { error: string }> {
  const phoneCalls = ctx.deps.phoneCalls;
  if (!phoneCalls) return refusal("phone_calls_unavailable", "Phone calls are not available.");
  const canonical = canonicalPlaceCall(args);
  if ("error" in canonical) return refusal("place_call_invalid", canonical.error);
  const blocked = await phoneCalls.doNotCallRefusal(ctx.run.userId, canonical.to);
  if (blocked) return blocked;
  return {
    args: canonical,
    summary: placeCallCardSummary(
      canonical,
      phoneCalls.limits.maxCallMinutes,
      await phoneCalls.needsLine(ctx.run.userId),
    ),
  };
}

/** Calls the bot places to phone numbers for its user. */
export const phoneCallTools: ToolHandlers = {
  async place_call(ctx, call) {
    const { deps, run, thread } = ctx;
    const phoneCalls = deps.phoneCalls;
    if (!phoneCalls) return call.finish({ error: "Phone calls are not available." });
    const input = canonicalPlaceCall(call.args);
    if ("error" in input) return call.finish(input);
    return call.finish(
      await phoneCalls.place(
        {
          id: run.id,
          spaceId: run.spaceId,
          userId: run.userId,
          botId: ctx.bot.id,
          threadId: thread.id,
        },
        input,
        call.effectKey,
        deps,
      ),
    );
  },
  async read_phone_call(ctx, call) {
    const phoneCalls = ctx.deps.phoneCalls;
    if (!phoneCalls) return call.finish({ error: "Phone calls are not available." });
    return call.finish(
      await phoneCalls.readForBot(
        { userId: ctx.run.userId, botId: ctx.bot.id, threadId: ctx.thread.id },
        String(call.args.call_id ?? ""),
      ),
    );
  },
};
