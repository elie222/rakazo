import type { CalendarResponse } from "@rakazo/contracts";
import { MailOperation } from "@rakazo/contracts";
import { redactConnectorPayload } from "../integrations/connector-safety.js";
import { requestNativeCalendar } from "../personal-calendar/native-calendar.js";
import type { ToolHandler } from "../runs/tools/run-tool-gate.js";

function outcome(result: CalendarResponse, secrets: string[]) {
  // Mail is written by anyone who can email the owner, so it reads like the bot's own inbox.
  if (result.status === "ok")
    return { untrusted: true, status: "ok", data: redactConnectorPayload(result.data, secrets) };
  const message = {
    denied: "Access to Mail was denied on the Mac.",
    cancelled: "The owner cancelled this Mail request.",
    unavailable: "Mail or that message is unavailable in this run.",
    unsupported:
      "Mail is only available when the owner sends the message from the desktop app on a Mac.",
    expired:
      "The Mac did not respond before the request expired. Ask the owner to open this chat in the desktop app and send a new message to try again.",
    uncertain: "The draft may have been saved. Ask the owner to check their drafts.",
  };
  return { ...result, error: message[result.status] };
}

export const mailTool: ToolHandler = async (ctx, call) => {
  const parsed = MailOperation.safeParse({ action: call.name, input: call.args });
  if (!parsed.success)
    return call.finish({ error: parsed.error.issues[0]?.message ?? "Invalid Mail request." });
  if (await ctx.trust.receivedOutsideMessage())
    return call.finish(outcome({ status: "unavailable" }, ctx.secrets));
  return call.finish(
    outcome(
      await requestNativeCalendar(
        ctx.deps,
        ctx.run,
        { owner: ctx.workerId, fence: ctx.fence },
        parsed.data,
        ctx.context.signal,
      ),
      ctx.secrets,
    ),
  );
};
