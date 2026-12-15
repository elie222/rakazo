import type { ComputerStatus, ThreadSnapshot } from "@rakazo/contracts";

// A live event can change one field while the server independently updates another.
// Include keys removed locally so a dismissed warning or released lease stays cleared.
function mergeComputerUpdates(
  initial: ComputerStatus,
  current: ComputerStatus,
  fetched: ComputerStatus,
  newerTranscript: boolean,
) {
  if (initial.computerId !== current.computerId || current.computerId !== fetched.computerId)
    return fetched;
  const merged = { ...fetched };
  const keys = Object.keys({ ...initial, ...current }) as (keyof ComputerStatus)[];
  const changed = new Set(keys.filter((key) => current[key] !== initial[key]));
  // A later thread event can answer the takeover and resume the run.
  if (newerTranscript) {
    changed.delete("takeoverRequested");
    changed.delete("busyBotName");
  }
  // Ownership and the lease authorizing it must come from the same observation.
  const ownership = [
    "controlHolder",
    "controlBotId",
    "controlledByOther",
    "controlLeaseId",
  ] as const;
  if (ownership.some((key) => changed.has(key))) {
    for (const key of ownership) changed.add(key);
  }
  for (const key of changed) Object.assign(merged, { [key]: current[key] });
  return merged;
}

// Thread events and computer updates have independent timelines.
export function withComputerUpdates(
  initial: ThreadSnapshot | undefined,
  existing: ThreadSnapshot,
  snap: ThreadSnapshot,
) {
  const current = existing.computer;
  const baseline = initial?.threadId === snap.threadId ? initial?.computer : undefined;
  if (current && baseline && snap.computer && current !== baseline) {
    return {
      ...snap,
      computer: mergeComputerUpdates(
        baseline,
        current,
        snap.computer,
        snap.cursor > existing.cursor,
      ),
    };
  }
  if (current && existing.cursor > snap.cursor && (!baseline || !snap.computer)) {
    return { ...snap, computer: current };
  }
  return snap;
}
