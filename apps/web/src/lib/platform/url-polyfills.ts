type UrlStatics = {
  canParse?: (value: string | URL, base?: string | URL) => boolean;
  parse?: (value: string | URL, base?: string | URL) => URL | null;
};

export function canParseUrl(value: string | URL, base?: string | URL): boolean {
  try {
    new URL(value, base);
    return true;
  } catch {
    return false;
  }
}

export function parseUrl(value: string | URL, base?: string | URL): URL | null {
  try {
    return new URL(value, base);
  } catch {
    return null;
  }
}

// URL.canParse (Chrome 120) and URL.parse (Chrome 126) postdate the browser build target and are
// called from shared module top-level code, which blanks the page on older Chromium browsers.
export function installUrlPolyfills(target: UrlStatics = URL): void {
  if (typeof target.canParse !== "function") target.canParse = canParseUrl;
  if (typeof target.parse !== "function") target.parse = parseUrl;
}

installUrlPolyfills();
