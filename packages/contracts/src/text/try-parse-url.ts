/** Parse a URL without calling `URL.canParse`, which older Safari and WebView runtimes lack. */
export function tryParseUrl(value: string, base?: string): URL | undefined {
  try {
    return base === undefined ? new URL(value) : new URL(value, base);
  } catch {
    return undefined;
  }
}
