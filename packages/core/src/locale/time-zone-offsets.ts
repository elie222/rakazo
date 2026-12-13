import { wallTime } from "../primitives/time.js";

export type TimeZoneOffset = { zone: string; offsetMinutes: number };

/** Every IANA zone this runtime knows, and UTC, with the offset from UTC it applies at `now`. */
export function timeZoneOffsets(now: Date): TimeZoneOffset[] {
  const zones = new Set<string>(Intl.supportedValuesOf("timeZone"));
  zones.add("UTC");
  const instant = now.getTime();
  return [...zones].sort().map((zone) => ({
    zone,
    offsetMinutes: Math.round((wallTime(instant, zone) - instant) / 60_000),
  }));
}

/** "UTC-06:00" for -360 and "UTC+05:30" for 330. */
export function utcOffsetLabel(offsetMinutes: number): string {
  const minutes = Math.abs(offsetMinutes);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `UTC${offsetMinutes < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}
