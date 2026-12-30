const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const HOST_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;

/**
 * Verify that an OAuth callback URL uses HTTP on loopback with an explicit port.
 * Rejects remote hosts, credentials in the URL, and missing/invalid ports.
 */
export function isSiwcLoopbackCallbackUrl(raw: string | null | undefined): boolean {
  const trimmed = raw?.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password) return false;
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    const port = Number(parsed.port);
    return Number.isInteger(port) && port >= 1 && port <= 65_535;
  } catch {
    return false;
  }
}

/**
 * Validate and trim a separate VM host identifier for self-hosted SIWC registrations.
 */
export function normalizeSiwcHostId(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return HOST_ID_PATTERN.test(trimmed) ? trimmed : null;
}
