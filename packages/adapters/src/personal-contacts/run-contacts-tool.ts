import type { CalendarResponse } from "@rakazo/contracts";
import { ContactsOperation } from "@rakazo/contracts";
import { requestNativeCalendar } from "../personal-calendar/native-calendar.js";
import type { ToolHandler } from "../runs/tools/run-tool-gate.js";

function outcome(result: CalendarResponse) {
  if (result.status === "ok") return result;
  const message = {
    denied: "Contacts access was denied on the Mac.",
    cancelled: "The owner cancelled this contacts search.",
    unavailable: "Contacts are unavailable in this run.",
    unsupported:
      "Contacts work only in a private chat sent from the desktop app on the owner's Mac.",
    expired:
      "The Mac did not respond before the contacts request expired. Ask the owner to open this chat in the desktop app and send a new message to try again.",
    uncertain: "The contacts search did not finish. Try again.",
  };
  return { ...result, error: message[result.status] };
}

export const contactsTool: ToolHandler = async (ctx, call) => {
  const parsed = ContactsOperation.safeParse({ action: call.name, input: call.args });
  if (!parsed.success)
    return call.finish({ error: parsed.error.issues[0]?.message ?? "Invalid contacts request." });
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
