const MIB = 1024 ** 2;
const UNITS = "bkmgtp";
const SIZE = /^(\d+(?:\.\d+)?)\s*(?:([bkmgtp])(?:i?b)?)?$/;

/**
 * Bytes a `--memory` value means to Apple's `container`: g, gb and gib are all GiB, no unit is
 * bytes, and the result is rounded down to whole MiB.
 */
export function vmMemoryBytes(value: string): number | undefined {
  const [, amount, unit = "b"] = SIZE.exec(value.trim().toLowerCase()) ?? [];
  if (!amount) return undefined;
  return Math.floor((Number(amount) * 1024 ** UNITS.indexOf(unit)) / MIB) * MIB;
}
