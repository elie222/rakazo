import { APP_USAGE_TODAY, DeviceActions } from "@rakazo/contracts";
import { toolEffectIdempotencyKey } from "@rakazo/core/node/approval-effect-key";
import { JsonColumnMismatchError, readJsonColumn, reportJsonColumnOnce } from "@rakazo/db";
import { approvedEffectOccurrence } from "../../approvals/approval-effect.js";
import type { RunContext } from "../../runs/assembly/run-context.js";
import type { ToolCall } from "../../runs/tools/run-tool-gate.js";
import { refusal } from "../../runs/turn/tool-refusal.js";
import { invokeDevice } from "../execution/device-invocations.js";
import {
  PHONE_GRANT_REQUIRED,
  PHONE_PLATFORM_UNAVAILABLE,
  PHONE_UNAVAILABLE,
} from "../execution/device-results.prompt.js";
import { grantedPhones } from "../registry/paired-phones.js";
import { currentDirectory } from "./list-devices.js";
import { PHONE_CHOICE_REQUIRED, PHONE_TARGET_REQUIRED } from "./phone-app-usage.prompt.js";
import {
  PHONE_APP_USAGE_TOOL,
  phoneAppUsageArgs,
  storedPhoneUsage,
} from "./phone-app-usage.tool-definition.js";
import { appFilter, chosenPhones, phoneChoiceForRequest, phoneRequestKey } from "./phone-choice.js";

const selectedPhoneUsage = phoneAppUsageArgs.transform(({ deviceId, ...rest }) => ({
  phone: deviceId,
  ...rest,
}));

/** The executor restores an approved request before preparation. All other calls use live input. */
export async function preparePhoneUsage(
  ctx: RunContext,
  owner: string,
  args: Record<string, unknown>,
  approved: boolean,
) {
  const input = (approved ? storedPhoneUsage : selectedPhoneUsage).safeParse(args);
  if (!input.success) return refusal("phone_args_invalid", PHONE_TARGET_REQUIRED);
  const query = input.data;
  const choice = ctx.state.phoneChoice;
  const request =
    choice &&
    phoneRequestKey(ctx.runId, {
      name: PHONE_APP_USAGE_TOOL,
      arguments: query.app === undefined ? {} : { app: query.app },
    });
  const binding = choice && request ? phoneChoiceForRequest(choice, request) : undefined;
  let selected = false;
  if (choice) {
    const directory = await currentDirectory(ctx);
    if (!directory) return refusal("phone_choice_changed", PHONE_CHOICE_REQUIRED);
    if (binding) {
      const targets = chosenPhones(ctx.runId, directory, binding);
      selected = query.phone === targets.deviceId;
      if (!selected && !targets.compareWith?.includes(query.phone))
        return refusal("phone_choice_changed", PHONE_CHOICE_REQUIRED);
    }
  }
  const phones = await grantedPhones(ctx.deps.prisma, owner, APP_USAGE_TODAY);
  if (!phones.some((device) => device.id === query.phone)) {
    // Recheck visibility after the grant lookup: the phone may have been unpaired since selection.
    const directory = ctx.run.userId === owner ? await currentDirectory(ctx) : null;
    if (!directory) return refusal("phone_unavailable", PHONE_UNAVAILABLE.error);
    const paired = directory.devices.find((d) => d.kind === "phone" && d.deviceId === query.phone);
    if (!paired) return refusal("phone_choice_changed", PHONE_CHOICE_REQUIRED);
    const platforms: readonly string[] = DeviceActions[APP_USAGE_TODAY].platforms;
    if (!platforms.includes(paired.platform))
      return refusal("phone_platform_unavailable", PHONE_PLATFORM_UNAVAILABLE);
    return refusal("phone_grant_required", PHONE_GRANT_REQUIRED);
  }
  if (selected && binding && request) {
    binding.request ??= request;
    // After an approval pause the old directory is gone. Keep both identities
    // available together until the next question, regardless of call order.
    if (binding === choice && !binding.compareWith?.length) choice.choiceId = null;
  }
  if (approved) return query;
  if (ctx.fence > 1) {
    const { consumedIds, counts, restoredPending } = ctx.state.effects;
    const filter = appFilter(query.app);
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
      if (saved.phone !== query.phone || appFilter(saved.app) !== filter) continue;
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
      // Reuse the exact spelling that keyed the effect, even if the model changed case.
      if (!replay || saved.app === query.app) replay = saved;
    }
    if (replay) return replay;
    if (unreadable) return refusal("phone_unavailable", PHONE_UNAVAILABLE.error);
  }
  return query;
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
