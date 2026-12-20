import { APP_USAGE_TODAY } from "@rakazo/contracts";
import { toolEffectIdempotencyKey } from "@rakazo/core/node/approval-effect-key";
import { JsonColumnMismatchError, readJsonColumn, reportJsonColumnOnce } from "@rakazo/db";
import { approvedEffectOccurrence } from "../../approvals/approval-effect.js";
import type { RunContext } from "../../runs/assembly/run-context.js";
import type { ToolCall } from "../../runs/tools/run-tool-gate.js";
import { refusal } from "../../runs/turn/tool-refusal.js";
import { invokeDevice } from "../execution/device-invocations.js";
import { PHONE_UNAVAILABLE } from "../execution/device-results.prompt.js";
import { grantedPhones } from "../registry/paired-phones.js";
import { choosePhoneError, NO_GRANTED_PHONE } from "./phone-app-usage.prompt.js";
import { PHONE_APP_USAGE_TOOL, phoneAppUsageArgs } from "./phone-app-usage.tool-definition.js";

const storedPhoneUsage = phoneAppUsageArgs.required({ phone: true });

// Android compares individual characters ignoring case. Whole-string casing can
// expand one character into several or change how the final letter is folded.
function appFilter(app: string | undefined) {
  if (app === undefined) return undefined;
  return Array.from(app, (letter) => {
    const upper = letter.toUpperCase();
    return (upper.length === letter.length ? upper : letter).toLowerCase().slice(0, letter.length);
  }).join("");
}

/** A retry can have a new tool-call ID. The saved request has the resolved ID, not the
 * original name, so a different grant cannot safely disambiguate that name on a retry. */
export async function preparePhoneUsage(
  ctx: RunContext,
  owner: string,
  args: Record<string, unknown>,
  approved: boolean,
) {
  const input = phoneAppUsageArgs.safeParse(args);
  if (!input.success) return refusal("phone_args_invalid", input.error.issues[0]!.message);
  const { phone, app } = input.data;
  const phones = await grantedPhones(ctx.deps.prisma, owner, APP_USAGE_TODAY);
  if (approved) {
    return phone && phones.some((device) => device.id === phone)
      ? { ...input.data, phone }
      : refusal("phone_unavailable", PHONE_UNAVAILABLE.error);
  }
  const target = resolvePhoneTarget(phones, phone);
  if ("error" in target) return refusal("phone_unavailable", target.error);
  const query = { ...input.data, phone: target.deviceId };
  if (ctx.fence > 1) {
    const { consumedIds, counts, restoredPending } = ctx.state.effects;
    const filter = appFilter(app);
    const prior = await ctx.deps.prisma.externalEffect.findMany({
      where: { runId: ctx.runId, spaceId: ctx.run.spaceId, kind: PHONE_APP_USAGE_TOOL },
      select: { id: true, request: true, idempotencyKey: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    let replay: typeof query | undefined;
    let unreadable = false;
    for (const effect of prior) {
      if (consumedIds.has(effect.id)) continue;
      let saved: typeof query;
      try {
        saved = readJsonColumn(
          storedPhoneUsage,
          effect.request,
          { table: "external_effects", column: "request", id: effect.id },
          "reject",
        );
      } catch (error) {
        if (!(error instanceof JsonColumnMismatchError)) throw error;
        reportJsonColumnOnce("Skipping an invalid saved phone query", error.row);
        unreadable = true;
        continue;
      }
      if (appFilter(saved.app) !== filter) continue;
      // A unique name distinguishes a new target only while the old phone
      // was also considered. Losing a grant can make a shared name unique.
      if (
        saved.phone !== target.deviceId &&
        phone &&
        (phone === target.deviceId || phones.some(({ id }) => id === saved.phone))
      )
        continue;
      // Checkpoints reserve both answered calls and the pending call. Only the latter
      // can still be the query we are about to resume.
      const key = toolEffectIdempotencyKey(ctx.runId, PHONE_APP_USAGE_TOOL, saved);
      const occurrence = approvedEffectOccurrence(effect.idempotencyKey, key);
      if (
        occurrence !== undefined &&
        occurrence < (counts.get(key) ?? 0) &&
        !(restoredPending?.fingerprint === key && restoredPending.occurrence === occurrence)
      )
        continue;
      if (saved.phone !== target.deviceId)
        return refusal("phone_unavailable", PHONE_UNAVAILABLE.error);
      // Reuse the exact spelling that keyed the effect, even if the model changed case.
      if (!replay || saved.app === app) replay = saved;
    }
    if (replay) return replay;
    // A missing binding cannot justify starting a new query on another phone.
    if (unreadable) return refusal("phone_unavailable", PHONE_UNAVAILABLE.error);
  }
  return query;
}

/**
 * The phone a call names, by id or by name, or the only granted one. Resolved before approval so
 * the card and the effect name one device, and a phone that goes away never falls back to another.
 */
export function resolvePhoneTarget(
  phones: readonly { id: string; name: string }[],
  requested: string | undefined,
): { deviceId: string } | { error: string } {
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
