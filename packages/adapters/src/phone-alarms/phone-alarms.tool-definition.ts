import type { ConnectorTool } from "@rakazo/adapter-kit";
import { PhoneAlarmActions } from "@rakazo/contracts";
import * as z from "zod";

const UNCONFIRMED =
  "If the result says checkClockApp, never say it is set: say you asked the phone, and ask the owner to check their Clock app.";

const descriptions: Record<keyof typeof PhoneAlarmActions, string> = {
  set_alarm: `Set an alarm on the phone the owner is chatting from. It rings once, the next time the phone's clock shows time (24-hour HH:MM), so never more than a day ahead. For any later day, or an alarm that repeats, do not call this: tell the owner it is not possible, and offer at most a message at that time. A routine cannot set one either. For a time from now, such as in 6 hours, use start_timer. The result's date is the day it rings by the phone's clock: tell the owner that day. It cannot be changed later. ${UNCONFIRMED}`,
  start_timer: `Start a timer of up to 24 hours on the phone the owner is chatting from. The phone rings, not you. Pass hours, minutes or seconds, leaving out zeros. It cannot be changed later. ${UNCONFIRMED}`,
  list_alarms:
    "List the alarms and timers bots set on the owner's iPhone, with their name and time or length. The id is only for cancel_alarm: never show it. Android cannot list them.",
  cancel_alarm:
    "Cancel an alarm or timer a bot set on the owner's iPhone. Pass its id with exactly the label and time, or hours, minutes or seconds, from setting it or from list_alarms: the owner approves those, and the phone checks them. If several match, ask the owner which one. On Android the owner stops it in their Clock app.",
};

export const phoneAlarmTools: ConnectorTool[] = Object.entries(PhoneAlarmActions).map(
  ([name, schema]) => ({
    name,
    description: descriptions[name as keyof typeof PhoneAlarmActions],
    inputSchema: z.toJSONSchema(schema, { io: "input" }),
    readOnly: name === "list_alarms",
  }),
);
