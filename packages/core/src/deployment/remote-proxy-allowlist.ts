const IPV4_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6_PATTERN = /^[0-9a-f:]+$/i;

function isValidIpv4(ip: string): boolean {
  if (!IPV4_PATTERN.test(ip)) return false;
  const parts = ip.split(".").map(Number);
  return parts.every((octet) => octet >= 0 && octet <= 255);
}

/**
 * Strip IPv4-mapped IPv6 prefix (`::ffff:192.168.1.10` -> `192.168.1.10`) and surrounding brackets.
 */
function stripMappedPrefix(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (cleaned.startsWith("::ffff:")) {
    const candidate = cleaned.slice("::ffff:".length);
    if (isValidIpv4(candidate)) return candidate;
  }
  return cleaned;
}

/**
 * Validate and normalize an optional LAN HTTPS reverse-proxy IP address.
 * Rejects empty strings, wildcards (`0.0.0.0`, `::`, `*`), hostnames, and malformed values.
 */
export function normalizeRemoteProxyIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const normalized = stripMappedPrefix(raw);
  if (!normalized || normalized === "0.0.0.0" || normalized === "::") return null;
  if (isValidIpv4(normalized)) return normalized;
  if (normalized.includes(":") && IPV6_PATTERN.test(normalized)) return normalized;
  return null;
}

/**
 * Check whether an incoming socket `remoteAddress` matches the configured proxy IP
 * (or loopback). Fails closed when `remoteAddress` is missing or does not match.
 */
export function isAllowedRemoteProxyPeer(input: {
  remoteAddress: string | null | undefined;
  allowedProxyIp: string | null | undefined;
}): boolean {
  const allowed = normalizeRemoteProxyIp(input.allowedProxyIp);
  if (!allowed || !input.remoteAddress) return false;
  const peer = stripMappedPrefix(input.remoteAddress);
  return peer === allowed;
}
