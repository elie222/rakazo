import type { CalendarResponse } from "@rakazo/contracts";
import { NotesOperation } from "@rakazo/contracts";
import { requestNativeCalendar } from "../personal-calendar/native-calendar.js";
import type { ToolHandler } from "../runs/tools/run-tool-gate.js";

function outcome(result: CalendarResponse) {
  if (result.status === "ok") return result;
  const message = {
    denied: "Access to Notes was denied on the Mac.",
    cancelled: "The owner cancelled this Notes request.",
    unavailable: "Notes or that note is unavailable in this run.",
    unsupported:
      "Notes is only available when the owner sends the message from the desktop app on a Mac.",
    expired:
      "The Mac did not respond before the request expired. Ask the owner to open this chat in the desktop app and send a new message to try again.",
    uncertain: "The note may have been saved. Search for it before creating another.",
  };
  return { ...result, error: message[result.status] };
}

export const notesTool: ToolHandler = async (ctx, call) => {
  const parsed = NotesOperation.safeParse({ action: call.name, input: call.args });
  if (!parsed.success)
    return call.finish({ error: parsed.error.issues[0]?.message ?? "Invalid Notes request." });
  if (await ctx.trust.receivedOutsideMessage())
    return call.finish(outcome({ status: "unavailable" }));
  return call.finish(
    outcome(
      await requestNativeCalendar(
        ctx.deps,
        ctx.run,
        { owner: ctx.workerId, fence: ctx.fence },
        parsed.data,
        ctx.context.signal,
      ),
    ),
  );
};
