import { isCalendarOperation, LocationResults, NativeDeviceOperation } from "@rakazo/contracts";
import { uncertainEffectResult } from "../approvals/approval-effect.js";
import { redactConnectorPayload } from "../integrations/connector-safety.js";
import { locationSecrets } from "../personal-location/location-secrets.js";
import { addRunSecrets } from "../runs/assembly/run-context.js";
import type { ToolHandler } from "../runs/tools/run-tool-gate.js";
import { macAppFailure } from "./mac-app.prompt.js";
import { requestNativeCalendar } from "./native-calendar.js";

export const macAppTool: ToolHandler = async (ctx, call) => {
  const parsed = NativeDeviceOperation.safeParse({ action: call.name, input: call.args });
  if (!parsed.success || isCalendarOperation(parsed.data))
    return call.finish({ error: "Invalid Mac request." });
  const operation = parsed.data;
  const result = (await ctx.trust.receivedOutsideMessage())
    ? { status: "unavailable" as const }
    : await requestNativeCalendar(
        ctx.deps,
        ctx.run,
        { owner: ctx.workerId, fence: ctx.fence },
        operation,
        ctx.context.signal,
        // Two identical texts may be deliberately sent in separately approved calls.
        operation.action === "send_mac_message" ? call.effectKey : undefined,
      );
  if (result.status !== "ok")
    return call.finish({ status: result.status, error: macAppFailure(operation, result.status) });
  if (operation.action !== "get_current_location") {
    const data = redactConnectorPayload(result.data, ctx.secrets);
    return call.finish({ untrusted: true, status: "ok", data });
  }
  const fix = LocationResults.get_current_location.parse(result.data);
  const answer = {
    status: "ok",
    latitude: fix.latitude.toFixed(3),
    longitude: fix.longitude.toFixed(3),
    ...(fix.accuracyMeters === undefined ? {} : { accuracyMeters: Math.round(fix.accuracyMeters) }),
    capturedAt: fix.capturedAt,
  };
  // The model sees the position for this run; what the run stores and shows has it redacted.
  addRunSecrets(ctx, locationSecrets(answer.latitude, answer.longitude));
  const stored = await call.persistEffectResult(redactConnectorPayload(answer, ctx.secrets));
  return stored ? answer : uncertainEffectResult(call.name, call.args);
};
