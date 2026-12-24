import type { ConnectorTool } from "@rakazo/adapter-kit";
import { PhoneAlarmActions } from "@rakazo/contracts";
import * as z from "zod";

const descriptions: Record<keyof typeof PhoneAlarmActions, string> = {
  set_alarm:
    "Set an alarm on the phone the owner is chatting from. It rings once, the next time the phone's clock shows that time, so at most 24 hours ahead: tell the owner which day. For a time from now, such as in 6 hours, use start_timer. It cannot be changed later. If the result says checkClockApp, the phone did not confirm it: ask the owner to check their Clock app.",
  start_timer:
    "Start a timer of up to 24 hours on the phone the owner is chatting from. It cannot be changed later. If the result says checkClockApp, the phone did not confirm it: ask the owner to check their Clock app.",
  list_alarms:
    "List the alarms and timers bots set on the owner's iPhone, by id with their time or length. Android cannot list them.",
  cancel_alarm:
    "Cancel an alarm or timer a bot set on the owner's iPhone. Use the id from setting it or from list_alarms. alarm is its name and time in the owner's words, such as Wake up, 7:00, for them to approve. On Android the owner stops it in their Clock app.",
};

export const phoneAlarmTools: ConnectorTool[] = Object.entries(PhoneAlarmActions).map(
  ([name, schema]) => ({
    name,
    description: descriptions[name as keyof typeof PhoneAlarmActions],
    inputSchema: z.toJSONSchema(schema, { io: "input" }),
    readOnly: name === "list_alarms",
  }),
);
