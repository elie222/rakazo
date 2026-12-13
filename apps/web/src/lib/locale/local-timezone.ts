import type { TimeZoneOffset } from "@rakazo/core";
import { canonicalTimeZone, utcOffsetLabel } from "@rakazo/core";

/**
 * Timezones to offer in pickers, always including `current`. With the server's list each reads
 * with the offset the server applies to it; without one (an older server, or still loading) the
 * runtime's own IANA list is offered by name alone.
 */
export function timezoneOptions(
  current?: string | null,
  offsets?: readonly TimeZoneOffset[],
): { value: string; label: string }[] {
  const known = new Map(offsets?.map((entry) => [entry.zone, entry.offsetMinutes]));
  const zones = new Set<string>(
    offsets
      ? known.keys()
      : typeof Intl.supportedValuesOf === "function"
        ? Intl.supportedValuesOf("timeZone")
        : [],
  );
  zones.add("UTC");
  if (current) zones.add(current);
  return [...zones]
    .sort((a, b) => a.localeCompare(b))
    .map((zone) => {
      const name = zone.replaceAll("_", " ");
      const offset = known.get(zone) ?? known.get(canonicalTimeZone(zone));
      return {
        value: zone,
        label:
          offset === undefined || zone === "UTC" ? name : `${name} (${utcOffsetLabel(offset)})`,
      };
    });
}
