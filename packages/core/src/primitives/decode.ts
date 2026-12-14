/**
 * A percent-encoded value, decoded. A malformed escape (a truncated or non-hex `%`) makes
 * `decodeURIComponent` throw; callers read values a server set, so a broken one is an empty
 * value to refuse, not a raw `URIError` to surface.
 */
export function decodePercentEncoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return "";
  }
}
