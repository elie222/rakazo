export const MCP_OAUTH_CHANNEL = "rakazo-mcp-oauth";
export const MCP_OAUTH_STORAGE_TTL_MS = 10 * 60_000;
const MAX_LEGACY_SPACE_ID_LENGTH = 256;

export type StructuredMcpOAuthSession = {
  legacy?: false;
  spaceId: string | null;
  serverId?: string;
  expectedIssuer: string;
  issRequired: boolean;
  expiresAt: number;
};

export type StoredMcpOAuthSession =
  | StructuredMcpOAuthSession
  | {
      legacy: true;
      spaceId: string;
    };

/** Pre-deploy web tabs stored only the raw Space ID (or `""` for the personal Space). */
function isLegacySpaceIdValue(raw: string): boolean {
  if (raw === "") return true;
  if (raw.length > MAX_LEGACY_SPACE_ID_LENGTH) return false;
  if (raw.startsWith("{") || raw.startsWith("[")) return false;
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return !/\s/.test(raw);
}

export function parseStoredMcpOAuthSession(
  raw: string | null,
  now: number = Date.now(),
): StoredMcpOAuthSession | null {
  if (raw === null) return null;
  if (!raw.startsWith("{")) {
    return isLegacySpaceIdValue(raw) ? { legacy: true, spaceId: raw } : null;
  }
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
    ...(typeof record.serverId === "string" && record.serverId.length > 0
      ? { serverId: record.serverId }
      : {}),
    expectedIssuer: record.expectedIssuer,
    issRequired: record.issRequired,
    expiresAt: record.expiresAt,
  };
}

function pruneStoredMcpOAuthSessions(channel: string, serverId?: string, now = Date.now()): void {
  try {
    const prefix = `${channel}:`;
    const toRemove: string[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(prefix)) continue;
      const parsed = parseStoredMcpOAuthSession(localStorage.getItem(key), now);
      if (!parsed || (serverId !== undefined && !parsed.legacy && parsed.serverId === serverId)) {
        toRemove.push(key);
      }
    }
    for (const key of toRemove) localStorage.removeItem(key);
  } catch {
    // Storage may be unavailable in restricted browser contexts.
  }
}

export function writeStoredMcpOAuthSession(
  channel: string,
  state: string,
  session: Omit<StructuredMcpOAuthSession, "expiresAt" | "legacy"> & { expiresAt?: number },
): void {
  try {
    pruneStoredMcpOAuthSessions(channel, session.serverId);
    localStorage.setItem(
      `${channel}:${state}`,
      JSON.stringify({
        spaceId: session.spaceId ?? "",
        ...(session.serverId ? { serverId: session.serverId } : {}),
        expectedIssuer: session.expectedIssuer,
        issRequired: session.issRequired,
        expiresAt: session.expiresAt ?? Date.now() + MCP_OAUTH_STORAGE_TTL_MS,
      }),
    );
  } catch {
    // Without storage the callback page refuses unverified redirects.
  }
}

/** Stores a plain Space ID entry when talking to an earlier API release that omits issuer fields. */
export function writeLegacyMcpOAuthSession(
  channel: string,
  state: string,
  spaceId: string | null,
): void {
  try {
    pruneStoredMcpOAuthSessions(channel);
    localStorage.setItem(`${channel}:${state}`, spaceId ?? "");
  } catch {
    // Storage may be unavailable in restricted browser contexts.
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
