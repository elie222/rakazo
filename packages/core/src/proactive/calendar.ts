export interface BusyOccurrence {
  id: string;
  version: string;
  title: string;
  start: number;
  end: number;
}
export function upcomingConflicts(input: readonly BusyOccurrence[], now: number) {
  const events = input
    .filter((e) => e.end > now && e.start < now + 48 * 3600000 && e.end > e.start)
    .sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
  const result = [];
  for (const [index, first] of events.entries()) {
    for (let i = index + 1; i < events.length; i++) {
      const second = events[i];
      if (!second || second.start >= first.end) break;
      if (second.start <= now || first.id === second.id) continue;
      const end = Math.min(first.end, second.end);
      result.push({
        key: JSON.stringify([
          first.id,
          second.id,
          first.start,
          first.end,
          second.start,
          second.end,
        ]),
        first,
        second,
        start: second.start,
        end,
      });
      if (result.length > 100) throw new Error("Too many overlapping events");
    }
  }
  return result;
}
export function nextSourceCheck(lastAttempt: Date, everyMinutes: number, notBefore: Date | null) {
  return new Date(
    Math.max(lastAttempt.getTime() + everyMinutes * 60_000, notBefore?.getTime() ?? 0),
  );
}
