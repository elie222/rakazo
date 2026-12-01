export const MCP_OAUTH_CHANNEL = "rakazo-mcp-oauth";
export const PENDING_CALLBACK_TTL_MS = 10 * 60_000;
const MAX_LEGACY_SPACE_ID_LENGTH = 256;
const EXPECTATION_KEY_SEGMENT = ":expect:";

export type StructuredMcpOAuthSession = {
  legacy?: false;
  spaceId: string | null;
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

function spaceKey(channel: string, state: string): string {
  return `${channel}:${state}`;
}

function expectationKey(channel: string, state: string): string {
  return `${channel}${EXPECTATION_KEY_SEGMENT}${state}`;
}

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

function parseExpectationPayload(
  raw: string | null,
  now: number = Date.now(),
): { expectedIssuer: string; issRequired: boolean; expiresAt: number } | null {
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
    expectedIssuer: record.expectedIssuer,
    issRequired: record.issRequired,
    expiresAt: record.expiresAt,
  };
}

function pruneExpiredMcpOAuthSessions(channel: string, now = Date.now()): void {
  try {
    const expectPrefix = `${channel}${EXPECTATION_KEY_SEGMENT}`;
    const expiredStates: string[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(expectPrefix)) continue;
      if (!parseExpectationPayload(localStorage.getItem(key), now)) {
        expiredStates.push(key.slice(expectPrefix.length));
      }
    }
    for (const state of expiredStates) {
      localStorage.removeItem(expectationKey(channel, state));
      localStorage.removeItem(spaceKey(channel, state));
    }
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
    pruneExpiredMcpOAuthSessions(channel);
    // Keep `${channel}:${state}` as the raw Space ID for compatibility with an earlier
    // web callback build during rolling deploys or rollbacks, and store issuer metadata
    // under a companion expectation key.
    localStorage.setItem(
      expectationKey(channel, state),
      JSON.stringify({
        expectedIssuer: session.expectedIssuer,
        issRequired: session.issRequired,
        expiresAt: session.expiresAt ?? Date.now() + PENDING_CALLBACK_TTL_MS,
      }),
    );
    localStorage.setItem(spaceKey(channel, state), session.spaceId ?? "");
  } catch {
    // Never leave a Space ID key behind without its companion expectation.
    removeStoredMcpOAuthSession(channel, state);
  }
}

/** Stores a plain Space ID entry when talking to an earlier API release that omits issuer fields. */
export function writeLegacyMcpOAuthSession(
  channel: string,
  state: string,
  spaceId: string | null,
): void {
  try {
    pruneExpiredMcpOAuthSessions(channel);
    localStorage.removeItem(expectationKey(channel, state));
    localStorage.setItem(spaceKey(channel, state), spaceId ?? "");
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
    const expKey = expectationKey(channel, state);
    const spKey = spaceKey(channel, state);
    const rawExpect = localStorage.getItem(expKey);
    if (rawExpect !== null) {
      const parsed = parseExpectationPayload(rawExpect, now);
      if (!parsed) {
        localStorage.removeItem(expKey);
        localStorage.removeItem(spKey);
        return null;
      }
      const rawSpace = localStorage.getItem(spKey);
      if (rawSpace !== null && !isLegacySpaceIdValue(rawSpace)) {
        localStorage.removeItem(expKey);
        localStorage.removeItem(spKey);
        return null;
      }
      return {
        spaceId: rawSpace,
        expectedIssuer: parsed.expectedIssuer,
        issRequired: parsed.issRequired,
        expiresAt: parsed.expiresAt,
      };
    }
    const rawSpace = localStorage.getItem(spKey);
    if (rawSpace === null) return null;
    if (isLegacySpaceIdValue(rawSpace)) {
      return { legacy: true, spaceId: rawSpace };
    }
    localStorage.removeItem(spKey);
    return null;
  } catch {
    return null;
  }
}

export function removeStoredMcpOAuthSession(channel: string, state: string): void {
  try {
    localStorage.removeItem(spaceKey(channel, state));
    localStorage.removeItem(expectationKey(channel, state));
  } catch {
    // Storage may be unavailable in restricted browser contexts.
  }
}
