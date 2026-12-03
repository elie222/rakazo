import { isLocalhostOrLoopbackIp, isPrivateNetworkHost } from "@rakazo/contracts";

/** Point a loopback noVNC URL at the same host the app uses for the API. */
export function embeddableScreenUrl(url: string | null, apiBase: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    const api = new URL(apiBase);
    // A deployment behind one HTTPS origin proxies /novnc/ there, like the web client relies on,
    // even when WEB_ORIGIN still names an address this device cannot reach.
    if (
      api.protocol === "https:" &&
      isProxiedScreenPage(url) &&
      (parsed.protocol === "http:" || isPrivateNetworkHost(parsed.hostname))
    ) {
      return `${api.origin}${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    if (isLocalhostOrLoopbackIp(parsed.hostname) && !isLocalhostOrLoopbackIp(api.hostname)) {
      parsed.hostname = api.hostname;
    }
    if (parsed.protocol === "http:" && !isPrivateNetworkHost(parsed.hostname)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Whether a screen URL goes through the web server's screen proxy, which answers probes. The
 * API hands it out sealed for the web server's address, which needn't be the API's own, so
 * only the session path tells.
 */
export function isProxiedScreenPage(url: string): boolean {
  try {
    return new URL(url).pathname.startsWith("/novnc/session/");
  } catch {
    return false;
  }
}
