const CONNECTION_CODE_PREFIX = "rks1_";
const HOST_PORT_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:]+\])(?::[0-9]{1,5})?$/;
const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function parseHostParts(host) {
  try {
    const parsed = new URL(`http://${host}`);
    return { hostname: parsed.hostname.toLowerCase(), port: parsed.port };
  } catch {
    return null;
  }
}

export function hostnameOf(host) {
  const parts = parseHostParts(host);
  return parts ? parts.hostname.replace(/^\[|\]$/g, "") : "";
}

export function normalizeHost(raw) {
  if (typeof raw !== "string") return null;
  let value = raw.trim().toLowerCase();
  if (!value || value.length > 260) return null;
  if (value.startsWith("http://") || value.startsWith("https://")) {
    try {
      const parsed = new URL(value);
      if (parsed.username || parsed.password) return null;
      value = parsed.host.toLowerCase();
    } catch {
      return null;
    }
  }
  value = value.replace(/^\.+/, "").replace(/\/+$/, "");
  if (
    !value ||
    value.includes("/") ||
    value.includes("?") ||
    value.includes("#") ||
    /\s/.test(value)
  ) {
    return null;
  }
  if (!HOST_PORT_PATTERN.test(value)) return null;
  try {
    const scheme = value.endsWith(":443") ? "https" : "http";
    const parsed = new URL(`${scheme}://${value}`);
    return parsed.host.toLowerCase();
  } catch {
    return null;
  }
}

export function siteKeyFromUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    return normalizeHost(parsed.host);
  } catch {
    return null;
  }
}

export function originFromUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function hostMatchesList(host, entries) {
  const normalized = normalizeHost(host);
  if (!normalized || !Array.isArray(entries)) return false;
  const hostParts = parseHostParts(normalized);
  if (!hostParts) return false;
  for (const raw of entries) {
    const entry = normalizeHost(raw);
    if (!entry) continue;
    if (entry === normalized) return true;
    const entryParts = parseHostParts(entry);
    if (!entryParts) continue;
    if (
      entryParts.port === "" &&
      (hostParts.hostname === entryParts.hostname ||
        hostParts.hostname.endsWith(`.${entryParts.hostname}`))
    ) {
      return true;
    }
  }
  return false;
}

export function isSiteAllowed(siteKey, config) {
  if (!siteKey || !config) return false;
  // Explicit exclusions always win, including subdomains beneath an allowed parent domain.
  if (hostMatchesList(siteKey, config.excludedHosts ?? [])) return false;
  if (config.mode === "all") return true;
  return hostMatchesList(siteKey, config.allowedHosts ?? []);
}

export function cookieDomainAppliesToSite(cookieDomain, siteKey, hostOnly) {
  const siteHostname = hostnameOf(siteKey);
  if (!siteHostname || typeof cookieDomain !== "string") return false;
  const isDotPrefixed = cookieDomain.startsWith(".");
  const normalizedDomain = cookieDomain.trim().toLowerCase().replace(/^\.+/, "");
  if (!normalizedDomain || /\s/.test(normalizedDomain) || normalizedDomain.includes("/")) {
    return false;
  }
  if (normalizedDomain === siteHostname) return true;
  if (hostOnly === true) return false;
  if (!normalizedDomain.includes(".")) return false;
  if (!isDotPrefixed && cookieDomain.includes(":")) return false;
  return siteHostname.endsWith(`.${normalizedDomain}`);
}

export function cookieDomainCrossesExcluded(cookieDomain, excludedHosts, hostOnly) {
  if (!Array.isArray(excludedHosts) || excludedHosts.length === 0) return false;
  const normalizedDomain = String(cookieDomain || "")
    .trim()
    .toLowerCase()
    .replace(/^\.+/, "");
  if (!normalizedDomain) return true;
  for (const raw of excludedHosts) {
    const entry = normalizeHost(raw);
    if (!entry) continue;
    const excludedHostname = hostnameOf(entry);
    if (!excludedHostname) continue;
    if (normalizedDomain === excludedHostname) return true;
    if (normalizedDomain.endsWith(`.${excludedHostname}`)) return true;
    if (hostOnly !== true && excludedHostname.endsWith(`.${normalizedDomain}`)) return true;
  }
  return false;
}

/**
 * Only literal loopback hosts (`localhost`, `127.0.0.1`, `::1`) or validated literal RFC1918 /
 * Tailscale CGNAT IPv4 addresses may use cleartext HTTP. Arbitrary DNS hostnames (including
 * spoofed prefixes like `10.example.com`) MUST use HTTPS.
 */
export function isLocalOrPrivateHost(hostname) {
  const host = String(hostname || "")
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
    return true;
  }
  const match = IPV4_PATTERN.exec(host);
  if (!match) return false;
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function decodeConnectionCode(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith(CONNECTION_CODE_PREFIX)) return null;
  const b64url = trimmed.slice(CONNECTION_CODE_PREFIX.length);
  if (!b64url) return null;
  try {
    const padded =
      b64url.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64url.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.apiUrl !== "string" || typeof parsed.token !== "string") return null;
    const api = new URL(parsed.apiUrl);
    if (api.username || api.password) return null;
    if (api.protocol === "http:") {
      if (!isLocalOrPrivateHost(api.hostname)) return null;
    } else if (api.protocol !== "https:") {
      return null;
    }
    if (!parsed.token.startsWith("rks_")) return null;
    return {
      apiUrl: api.origin,
      token: parsed.token,
      spaceName: typeof parsed.spaceName === "string" ? parsed.spaceName : "",
    };
  } catch {
    return null;
  }
}

export function mapChromeCookie(cookie) {
  const sameSiteMap = {
    strict: "Strict",
    lax: "Lax",
    no_restriction: "None",
  };
  const sameSite = sameSiteMap[cookie.sameSite];
  const secure = Boolean(cookie.secure) || sameSite === "None";
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path || "/",
    ...(cookie.session || !cookie.expirationDate ? {} : { expires: cookie.expirationDate }),
    httpOnly: Boolean(cookie.httpOnly),
    secure,
    ...(sameSite ? { sameSite } : {}),
    session: Boolean(cookie.session),
    hostOnly: Boolean(cookie.hostOnly),
  };
}
