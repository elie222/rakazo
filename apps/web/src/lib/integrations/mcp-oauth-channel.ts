export const MCP_OAUTH_CHANNEL = "rakazo-mcp-oauth";
export const MCP_OAUTH_STORAGE_TTL_MS = 10 * 60_000;

export type StoredMcpOAuthSession = {
  spaceId: string | null;
  expectedIssuer: string;
  issRequired: boolean;
  expiresAt: number;
};

export function parseStoredMcpOAuthSession(
  raw: string | null,
  now: number = Date.now(),
): StoredMcpOAuthSession | null {
  if (raw === null || !raw.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.expectedIssuer !== "string" ||
    record.expectedIssuer.length === 0 ||
    typeof record.issRequired !== "boolean" ||
    typeof record.expiresAt !== "number" ||
    !Number.isFinite(record.expiresAt) ||
    record.expiresAt <= now
  ) {
    return null;
  }
  return {
    spaceId: typeof record.spaceId === "string" ? record.spaceId : null,
    expectedIssuer: record.expectedIssuer,
    issRequired: record.issRequired,
    expiresAt: record.expiresAt,
  };
}

export function writeStoredMcpOAuthSession(
  channel: string,
  state: string,
  session: Omit<StoredMcpOAuthSession, "expiresAt"> & { expiresAt?: number },
): void {
  try {
    localStorage.setItem(
      `${channel}:${state}`,
      JSON.stringify({
        spaceId: session.spaceId ?? "",
        expectedIssuer: session.expectedIssuer,
        issRequired: session.issRequired,
        expiresAt: session.expiresAt ?? Date.now() + MCP_OAUTH_STORAGE_TTL_MS,
      }),
    );
  } catch {
    // Without storage the callback page refuses unverified redirects.
  }
}

export function readStoredMcpOAuthSession(
  channel: string,
  state: string,
  now: number = Date.now(),
): StoredMcpOAuthSession | null {
  try {
    const key = `${channel}:${state}`;
    const raw = localStorage.getItem(key);
    if (raw === null) return null;
    const parsed = parseStoredMcpOAuthSession(raw, now);
    if (!parsed) {
      localStorage.removeItem(key);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function removeStoredMcpOAuthSession(channel: string, state: string): void {
  try {
    localStorage.removeItem(`${channel}:${state}`);
  } catch {
    // Storage may be unavailable in restricted browser contexts.
  }
}
