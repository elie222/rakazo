import type { TimeZoneOffset } from "@rakazo/core";
import { utcOffsetLabel } from "@rakazo/core";

const usable = new Map<string, boolean>();

/** Whether this runtime can format in `zone`; the server may list one newer than its data. */
function usableHere(zone: string): boolean {
  let known = usable.get(zone);
  if (known === undefined) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: zone });
      known = true;
    } catch {
      known = false;
    }
    usable.set(zone, known);
  }
  return known;
}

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
  const served = [...known.keys()];
  const usable = served.filter(usableHere);
  // A browser too old for one of the server's names still offers the name it knows the zone by.
  const zones = new Set<string>(
    offsets && usable.length === served.length
      ? usable
      : [
          ...usable,
          ...(typeof Intl.supportedValuesOf === "function"
            ? Intl.supportedValuesOf("timeZone")
            : []),
        ],
  );
  zones.add("UTC");
  if (current) zones.add(current);
  return [...zones]
    .sort((a, b) => a.localeCompare(b))
    .map((zone) => {
      const name = zone.replaceAll("_", " ");
      const offset = known.get(zone);
      return {
        value: zone,
        label:
          offset === undefined || zone === "UTC" ? name : `${name} (${utcOffsetLabel(offset)})`,
      };
    });
}
