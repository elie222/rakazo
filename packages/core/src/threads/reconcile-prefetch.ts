import type { ComputerStatus, ThreadSnapshot } from "@rakazo/contracts";

// A live event can change one field while the server independently updates another.
// Include keys removed locally so a dismissed warning or released lease stays cleared.
function mergeComputerUpdates(
  initial: ComputerStatus,
  current: ComputerStatus,
  fetched: ComputerStatus,
  newerTranscript: boolean,
) {
  // A placeholder read before provisioning must not replace the new computer.
  if (current.computerId !== fetched.computerId) {
    return fetched.computerId === initial.computerId ? current : fetched;
  }
  if (initial.computerId !== current.computerId) return current;
  const merged = { ...fetched };
  const keys = Object.keys({ ...initial, ...current }) as (keyof ComputerStatus)[];
  const changed = new Set(keys.filter((key) => current[key] !== initial[key]));
  // A dismissal only covers readings up to the dismissed percentage.
  if (
    current.diskFullPercent === undefined &&
    initial.diskFullPercent !== undefined &&
    fetched.diskFullPercent !== undefined &&
    fetched.diskFullPercent > initial.diskFullPercent
  ) {
    changed.delete("diskFullPercent");
  }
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
  if (!current) return { refreshed: snap, local: null };
  if (!baseline || !snap.computer) {
    return {
      refreshed: existing.cursor > snap.cursor ? { ...snap, computer: current } : snap,
      local: current,
    };
  }
  const computer =
    current === baseline
      ? snap.computer
      : mergeComputerUpdates(baseline, current, snap.computer, snap.cursor > existing.cursor);
  // The idle/stop path keeps local run state, but disk and other computer updates
  // are independent of the transcript cursor.
  const local =
    existing.cursor > snap.cursor && current.computerId === computer.computerId
      ? {
          ...computer,
          busyBotName: current.busyBotName,
          takeoverRequested: current.takeoverRequested,
        }
      : computer;
  return { refreshed: { ...snap, computer }, local };
}
