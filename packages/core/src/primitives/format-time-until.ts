type TimeUntilUnit = "day" | "hour" | "minute";
type TimeUntil = { value: number; unit: TimeUntilUnit };

/** Wait until `iso` in one unit ("day", "hour", or "minute"); null when unknown. */
export function timeUntilParts(iso: string | null, now = Date.now()): TimeUntil | null {
  const at = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(at)) return null;
  const minutes = Math.max(1, Math.ceil((at - now) / 60_000));
  if (minutes < 60) return { value: minutes, unit: "minute" };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { value: hours, unit: "hour" };
  return { value: Math.floor(hours / 24), unit: "day" };
}

/** Like `timeUntilParts`, but null once `iso` is in the past so expired reset windows hide. */
export function futureTimeUntilParts(iso: string | null, now = Date.now()): TimeUntil | null {
  const at = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(at) || at <= now) return null;
  return timeUntilParts(iso, now);
}
