import type { SpaceEventReceiver } from "@rakazo/contracts";
import { jsonRoutineEvent } from "@rakazo/core";

export type EventMatch = {
  field: string;
  /** The top-level data key the field reads, so the JSON view can mark it. */
  key: string;
  wanted: string[];
  actual?: string;
};

/** The fields a receiver's filters asked for, with what this event held in each. */
export function eventMatches(
  receiver: Pick<SpaceEventReceiver, "routines">,
  data: Record<string, unknown>,
): EventMatch[] {
  const read = jsonRoutineEvent(data);
  const byField = new Map<string, EventMatch>();
  for (const routine of receiver.routines) {
    for (const [field, wanted] of Object.entries(routine.where ?? {})) {
      const value = read.field?.(field);
      const shown = value === undefined ? undefined : [value].flat().map(String).join(", ");
      const match = byField.get(field) ?? {
        field,
        key: field.split(".")[0] ?? field,
        wanted: [],
        ...(shown === undefined ? {} : { actual: shown }),
      };
      for (const value of wanted) if (!match.wanted.includes(value)) match.wanted.push(value);
      byField.set(field, match);
    }
  }
  return [...byField.values()];
}
