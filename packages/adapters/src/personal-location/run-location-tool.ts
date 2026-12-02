import type { CalendarResponse } from "@rakazo/contracts";
import { LocationOperation, LocationResults } from "@rakazo/contracts";
import { uncertainEffectResult } from "../approvals/approval-effect.js";
import { redactConnectorPayload } from "../integrations/connector-safety.js";
import { requestNativeCalendar } from "../personal-calendar/native-calendar.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import { addRunSecrets } from "../runs/assembly/run-context.js";
import type { ToolHandler } from "../runs/tools/run-tool-gate.js";
import { personalLocationTools } from "./personal-location.tool-definition.js";

const TOOL_NAME = personalLocationTools[0]!.name;

const errors: Record<Exclude<CalendarResponse["status"], "ok">, string> = {
  denied: "Location Services is off for Rakazo on the Mac.",
  cancelled: "The owner chose not to share their location.",
  unavailable: "The location is unavailable in this run.",
  unsupported:
    "The location is only available when the owner sends the message from the desktop app on a Mac.",
  expired:
    "The Mac did not respond before the request expired. Ask the owner to open this chat in the desktop app and send a new message to try again.",
  uncertain: "The location is unavailable in this run.",
};

/** About 100 m: enough for nearby places and weather, and coarser than the fix itself. */
const degrees = (value: number) => value.toFixed(3);

/** The run hides these wherever it stores or shows text, with and without their sign. */
function locationSecrets(...values: string[]) {
  return [...new Set(values.flatMap((value) => [value, value.replace(/^-/, "")]))];
}

/** A paused turn resumes with the location it already read, so the redactions come back too. */
export function restoreLocationRedactions(ctx: RunContext, toolName: string, content: unknown) {
  if (toolName !== TOOL_NAME || !Array.isArray(content)) return;
  for (const part of content as Array<{ type?: string; text?: string }>) {
    if (part.type !== "text" || !part.text) continue;
    try {
      const { latitude, longitude } = JSON.parse(part.text) as Record<string, unknown>;
      if (typeof latitude === "string" && typeof longitude === "string")
        addRunSecrets(ctx, locationSecrets(latitude, longitude));
    } catch {
      // Not this tool's answer.
    }
  }
}

export const locationTool: ToolHandler = async (ctx, call) => {
  const parsed = LocationOperation.safeParse({ action: call.name, input: call.args });
  if (!parsed.success) return call.finish({ error: "This tool takes no input." });
  const result: CalendarResponse = (await ctx.trust.receivedOutsideMessage())
    ? { status: "unavailable" }
    : await requestNativeCalendar(
        ctx.deps,
        ctx.run,
        { owner: ctx.workerId, fence: ctx.fence },
        parsed.data,
        ctx.context.signal,
      );
  if (result.status !== "ok") return call.finish({ ...result, error: errors[result.status] });
  const fix = LocationResults.get_current_location.parse(result.data);
  const answer = {
    status: "ok",
    latitude: degrees(fix.latitude),
    longitude: degrees(fix.longitude),
    ...(fix.accuracyMeters === undefined ? {} : { accuracyMeters: Math.round(fix.accuracyMeters) }),
    capturedAt: fix.capturedAt,
  };
  // The model sees the position for this run; what the run stores and shows has it redacted.
  addRunSecrets(ctx, locationSecrets(answer.latitude, answer.longitude));
  const stored = await call.persistEffectResult(redactConnectorPayload(answer, ctx.secrets));
  return stored ? answer : uncertainEffectResult(call.name, call.args);
};
