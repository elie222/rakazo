// One local conversion over private pipes. No account, prompt or connection data.
import { readFileSync } from "node:fs";
import { validTimezoneOrUtc, wallClock, zonedDateTime } from "../src/primitives/time.js";
import {
  routineCanEnd,
  routineEndUpdate,
  routineNeedsOneShotArm,
} from "../src/routines/routine-draft.js";

type Timing = {
  timezone: string;
  crons: string[];
  active: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  endsAt: string | null;
  watching: boolean;
  events: boolean;
  value?: string;
};

function convert(row: Timing) {
  const { timezone, crons, value } = row;
  if (!timezone || validTimezoneOrUtc(timezone) !== timezone) return { error: "zone" };
  if (row.active === false && routineNeedsOneShotArm(row, crons)) {
    if (value === undefined) return { kind: "once" };
    const run = /^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(value) && zonedDateTime(value, timezone);
    // A nonexistent local time must never silently arm a different run time.
    if (!run || wallClock(run, timezone).slice(0, 16).replace("T", " ") !== value)
      return { error: "time" };
    if (run.getTime() <= Date.now()) return { error: "past" };
    return { runAt: run.toISOString() };
  }
  if (!routineCanEnd(crons, row.watching, row.events)) return {};
  if (value === undefined) {
    const day = row.endsAt ? wallClock(new Date(row.endsAt), timezone).slice(0, 10) : "";
    return { kind: "end", day };
  }
  const patch = routineEndUpdate(row, value, true);
  if (value && (!/^\d{4}-\d\d-\d\d$/.test(value) || !patch.endsAt)) return { error: "day" };
  if (patch.endsAt && Date.parse(patch.endsAt) <= Date.now()) return { error: "ended" };
  return patch;
}

try {
  const input = readFileSync(0, "utf8");
  if (input.length > 4096) throw new Error();
  process.stdout.write(JSON.stringify(convert(JSON.parse(input))));
} catch {
  process.exitCode = 1;
}
