import { writeFile } from "node:fs/promises";
import { canLeaveMeeting } from "@rakazo/contracts";
import { meetingPlatformNames } from "@rakazo/core/meeting-display";
import { meetingStatusMessages } from "../src/meeting-status.ts";

const status = Object.fromEntries(
  (Object.keys(meetingStatusMessages) as (keyof typeof meetingStatusMessages)[]).map((key) => [
    key,
    { label: meetingStatusMessages[key].message, leave: canLeaveMeeting(key) },
  ]),
);
await writeFile(
  `${process.argv[2]}/meetings.json`,
  JSON.stringify({ platform: meetingPlatformNames, status }),
);
