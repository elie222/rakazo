import { APP_USAGE_TODAY } from "@autobots/contracts";
import type { PrismaClient } from "@autobots/db";
import type { RunContext } from "../../runs/assembly/run-context.js";
import type { ToolCall } from "../../runs/tools/run-tool-gate.js";
import { invokeDevice } from "../execution/device-invocations.js";
import { PHONE_UNAVAILABLE } from "../execution/device-results.prompt.js";
import { grantedPhones } from "../registry/paired-phones.js";
import { choosePhoneError, NO_GRANTED_PHONE } from "./phone-app-usage.prompt.js";

/**
 * The phone a call names, by id or by name, or the only granted one. Resolved before approval so
 * the card and the effect name one device, and a phone that goes away never falls back to another.
 */
export async function resolvePhoneTarget(
  prisma: PrismaClient,
  userId: string,
  requested: string | undefined,
): Promise<{ deviceId: string } | { error: string }> {
  const phones = await grantedPhones(prisma, userId, APP_USAGE_TODAY);
  if (!phones.length) return { error: NO_GRANTED_PHONE };
  const wanted = requested?.trim().toLowerCase();
  const matches = wanted
    ? phones.filter((phone) => phone.id === requested || phone.name.trim().toLowerCase() === wanted)
    : phones;
  return matches.length === 1
    ? { deviceId: matches[0]!.id }
    : { error: choosePhoneError(phones, requested) };
}

export async function phoneAppUsage(ctx: RunContext, call: ToolCall) {
  const { applied } = call;
  if (!applied || typeof call.args.phone !== "string") return call.finish(PHONE_UNAVAILABLE);
  if (!call.claimedEffect) {
    const early = await call.claimOrReturn("intended");
    if (early !== undefined) return early;
  }
  return invokeDevice(
    ctx.deps,
    ctx.run,
    { owner: ctx.workerId, fence: ctx.fence },
    applied.effect.id,
    {
      deviceId: call.args.phone,
      action: APP_USAGE_TODAY,
      input: call.args.app === undefined ? {} : { app: call.args.app },
    },
    ctx.context.signal,
  );
}
