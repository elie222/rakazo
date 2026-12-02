import type { CalendarResponse } from "@rakazo/contracts";
import { MacMessagesOperation } from "@rakazo/contracts";
import { requestNativeCalendar } from "../personal-calendar/native-calendar.js";
import { markReadOutsideContent } from "../runs/assembly/run-context.js";
import type { ToolHandler } from "../runs/tools/run-tool-gate.js";

const failures: Record<Exclude<CalendarResponse["status"], "ok">, string> = {
  denied:
    "macOS refused Rakazo access to Messages. Ask the owner to turn on Rakazo under Full Disk Access, and under Automation to send, in System Settings, Privacy & Security.",
  cancelled: "The owner cancelled this on their Mac.",
  unavailable:
    "Messages is unavailable in this run. It works only in a private chat the owner wrote from the desktop app on a Mac.",
  unsupported:
    "Messages is unavailable in this run. It works only in a private chat the owner wrote from the desktop app on a Mac.",
  expired:
    "The Mac did not respond in time. Ask the owner to open this chat in the desktop app on their Mac and send a new message to try again.",
  uncertain: "The text may have been sent. Read that chat before sending it again.",
};

export const macMessagesTool: ToolHandler = async (ctx, call) => {
  const parsed = MacMessagesOperation.safeParse({ action: call.name, input: call.args });
  if (!parsed.success)
    return call.finish({ error: parsed.error.issues[0]?.message ?? "Invalid Messages request." });
  const operation = parsed.data;
  const result = (await ctx.trust.receivedOutsideMessage())
    ? ({ status: "unavailable" } as const)
    : await requestNativeCalendar(
        ctx.deps,
        ctx.run,
        { owner: ctx.workerId, fence: ctx.fence },
        operation,
        ctx.context.signal,
        // The same text may be sent twice on purpose; each approved send is its own request.
        operation.action === "send_mac_message" ? call.effectKey : undefined,
      );
  if (result.status !== "ok") return call.finish({ ...result, error: failures[result.status] });
  if (operation.action === "send_mac_message") return call.finish(result);
  // Other people wrote these texts.
  await markReadOutsideContent(ctx, result.data);
  return call.finish({ untrusted: true, ...(result.data as object) });
};
