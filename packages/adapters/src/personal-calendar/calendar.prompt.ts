import type { CalendarResponse } from "@rakazo/contracts";

export function calendarOutcome(result: CalendarResponse) {
  if (result.status === "ok") return result;
  const message = {
    denied: "Calendar access was denied.",
    cancelled: "The owner cancelled this calendar operation.",
    unavailable: "That calendar or reminder list is unavailable in this run.",
    unsupported: "The selected calendar cannot preserve the requested operation.",
    expired:
      "The owner's device did not respond before the calendar request expired. Ask the owner to open this chat in the app they sent it from and send a new message to try again.",
    uncertain:
      "The write may have been saved. Check the same calendar or list before requesting another write.",
  };
  const error = message[result.status];
  return { status: result.status, error: result.detail ? `${error} ${result.detail}` : error };
}
