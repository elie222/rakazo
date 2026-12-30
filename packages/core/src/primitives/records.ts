/** A non-null object that is not an array, such as parsed JSON's `{}`. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `value` as a record, or undefined when it is not a non-null, non-array object. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

/** An object literal or `Object.create(null)`: not an array, date, buffer or class instance. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Creates a cached parser for a JSON configuration string. Throws a sanitized message (never
 * echoing raw input) when the string is set but invalid; returns `undefined` when unset.
 */
export function createCachedJsonParser<T>(
  label: string,
  parse: (value: unknown) => T,
): (raw: string | undefined) => T | undefined {
  let cached: { raw: string; value: T } | undefined;
  return (raw) => {
    if (raw === undefined) return undefined;
    if (cached?.raw === raw) return cached.value;
    try {
      const value = parse(JSON.parse(raw));
      cached = { raw, value };
      return value;
    } catch {
      throw new Error(`Invalid ${label} configuration`);
    }
  };
}
