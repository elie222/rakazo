import type { CalendarResponse } from "@rakazo/contracts";
import {
  isCalendarOperation,
  LocationResults,
  NativeDeviceOperation,
  PhoneAlarmResults,
} from "@rakazo/contracts";
import { locationSecrets } from "@rakazo/core";
import { uncertainEffectResult } from "../approvals/approval-effect.js";
import { redactConnectorPayload } from "../integrations/connector-safety.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import { addRunSecrets } from "../runs/assembly/run-context.js";
import type { ToolHandler } from "../runs/tools/run-tool-gate.js";
import { alarmDay, macAppFailure } from "./mac-app.prompt.js";
import { requestNativeCalendar } from "./native-calendar.js";

export const macAppTool: ToolHandler = async (ctx, call) => {
  const parsed = NativeDeviceOperation.safeParse({ action: call.name, input: call.args });
  if (!parsed.success || isCalendarOperation(parsed.data))
    return call.finish({ error: "Invalid device request." });
  const operation = parsed.data;
  const result = (await ctx.trust.receivedOutsideMessage())
    ? { status: "unavailable" as const }
    : await requestNativeCalendar(
        ctx.deps,
        ctx.run,
        { owner: ctx.workerId, fence: ctx.fence },
        operation,
        ctx.context.signal,
        // Separately approved writes can have identical inputs.
        call.effectKey,
      );
  if (result.status !== "ok" || operation.action !== "get_current_location")
    return call.finish(macAppOutcome(ctx, operation, result));
  const fix = LocationResults.get_current_location.parse(result.data);
  const answer = {
    status: "ok",
    latitude: fix.latitude.toFixed(3),
    longitude: fix.longitude.toFixed(3),
    ...(fix.accuracyMeters === undefined ? {} : { accuracyMeters: Math.round(fix.accuracyMeters) }),
    capturedAt: fix.capturedAt,
  };
  // The model sees the position for this run; what the run stores and shows has it redacted.
  const coordinates = locationSecrets(answer.latitude, answer.longitude);
  ctx.state.locationSecrets ??= [];
  ctx.state.locationSecrets.push(...coordinates);
  addRunSecrets(ctx, coordinates);
  const stored = await call.persistEffectResult(redactConnectorPayload(answer, ctx.secrets));
  return stored ? answer : uncertainEffectResult(call.name, call.args);
};

export function macAppOutcome(
  ctx: RunContext,
  operation: NativeDeviceOperation,
  result: CalendarResponse,
) {
  if (result.status !== "ok")
    return { status: result.status, error: macAppFailure(operation, result.status) };
  const data = redactConnectorPayload(result.data, ctx.secrets);
  if (operation.action !== "set_alarm") return { untrusted: true, status: "ok", data };
  const { ringsOn } = PhoneAlarmResults.set_alarm.parse(result.data);
  return { note: alarmDay(ringsOn), untrusted: true, status: "ok", data };
}
