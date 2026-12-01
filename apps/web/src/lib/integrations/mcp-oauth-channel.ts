export const MCP_OAUTH_CHANNEL = "rakazo-mcp-oauth";

export type StoredMcpOAuthSession = {
  spaceId: string | null;
  expectedIssuer?: string;
  issRequired?: boolean;
};

export function parseStoredMcpOAuthSession(raw: string | null): StoredMcpOAuthSession | null {
  if (raw === null) return null;
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        return {
          spaceId: typeof record.spaceId === "string" ? record.spaceId : null,
          expectedIssuer:
            typeof record.expectedIssuer === "string" ? record.expectedIssuer : undefined,
          issRequired: typeof record.issRequired === "boolean" ? record.issRequired : undefined,
        };
      }
    } catch {
      // Fall back to the legacy plain-string Space ID format.
    }
  }
  return { spaceId: raw };
}

export function writeStoredMcpOAuthSession(
  channel: string,
  state: string,
  session: StoredMcpOAuthSession,
): void {
  try {
    localStorage.setItem(
      `${channel}:${state}`,
      JSON.stringify({
        spaceId: session.spaceId ?? "",
        ...(session.expectedIssuer !== undefined ? { expectedIssuer: session.expectedIssuer } : {}),
        ...(session.issRequired !== undefined ? { issRequired: session.issRequired } : {}),
      }),
    );
  } catch {
    // Without storage the callback page finishes in the selected Space.
  }
}

export function readStoredMcpOAuthSession(
  channel: string,
  state: string,
): StoredMcpOAuthSession | null {
  try {
    return parseStoredMcpOAuthSession(localStorage.getItem(`${channel}:${state}`));
  } catch {
    return null;
  }
}

export function removeStoredMcpOAuthSession(channel: string, state: string): void {
  try {
    localStorage.removeItem(`${channel}:${state}`);
  } catch {
    // A key left behind only names a finished sign-in's Space.
  }
}
