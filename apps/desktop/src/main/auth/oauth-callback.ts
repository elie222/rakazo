import type {
  RakazoDesktopMcpOAuthCallback,
  RakazoDesktopMcpSignInExpectation,
  RakazoDesktopOAuthCallback,
} from "@rakazo/contracts";
import { matchesOAuthCallbackIss, readOAuthCallbackIss } from "@rakazo/contracts";
import { isMcpOAuthServerId } from "../windows/window-open.js";

export type OAuthCallbackFromOptions = {
  /** SSO callbacks must reach the API, including a loopback API on a separate port. */
  frameName?: string;
  /** App renderer origins — their `/callback` routes must not be treated as paste-flow codes. */
  excludeOrigins?: readonly string[];
};

/** The web app route a provider sends an MCP sign-in back to (a registered redirect URI). */
export const MCP_OAUTH_CALLBACK_PATH = "/mcp/oauth/callback";

export const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const MCP_EXPECTATION_TTL_MS = 10 * 60_000;
const MAX_MCP_EXPECTATIONS_PER_OWNER = 64;
const MAX_OAUTH_PARAM_LENGTH = 2048;

/**
 * An MCP sign-in popup has its own cookies, so the app's callback page would
 * arrive without a session. The main process takes the code from the redirect
 * instead and the app completes the sign-in itself.
 */
export function mcpOAuthCallbackFrom(
  url: string,
  appOrigin: string,
): { code: string | null; state: string; iss?: string } | undefined {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return undefined;
  }
  if (target.origin !== appOrigin || target.pathname !== MCP_OAUTH_CALLBACK_PATH) return undefined;
  if (target.searchParams.getAll("state").length !== 1) return undefined;
  const state = target.searchParams.get("state")?.trim();
  if (!state) return undefined;
  const issResult = readOAuthCallbackIss(target.searchParams);
  if (!issResult.ok) return undefined;
  const iss = issResult.iss !== undefined ? { iss: issResult.iss } : {};
  const codes = target.searchParams.getAll("code");
  if (codes.length > 1) return undefined;
  const code = codes[0]?.trim();
  if (code) return { code, state, ...iss };
  // A refusal (the user declined, or the provider did) ends the sign-in too.
  return target.searchParams.get("error")?.trim() ? { code: null, state, ...iss } : undefined;
}

/**
 * An MCP sign-in sent back to a loopback address the provider refused, or the user declined:
 * the redirect carries an error and no code. Reported so the app stops waiting on a window
 * showing an address nothing answers.
 */
export function mcpLoopbackRefusalFrom(
  url: string,
): { code: null; state: string; iss?: string } | undefined {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return undefined;
  }
  if (target.protocol !== "http:" || !LOOPBACK_HOSTS.has(target.hostname)) return undefined;
  if (target.searchParams.has("code") || !target.searchParams.get("error")?.trim())
    return undefined;
  if (target.searchParams.getAll("state").length !== 1) return undefined;
  const state = target.searchParams.get("state")?.trim();
  if (!state) return undefined;
  const issResult = readOAuthCallbackIss(target.searchParams);
  if (!issResult.ok) return undefined;
  return issResult.iss !== undefined
    ? { code: null, state, iss: issResult.iss }
    : { code: null, state };
}

/**
 * Loopback-redirect providers (e.g. `http://localhost:53692/callback`) put the
 * code in a URL the address-bar-less sign-in popup cannot show, so the main
 * process reads it from the navigation instead.
 */
export function oauthCallbackFrom(
  url: string,
  options: OAuthCallbackFromOptions = {},
): RakazoDesktopOAuthCallback | undefined {
  if (options.frameName === "rakazo-sso-oauth") return undefined;
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return undefined;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") return undefined;
  if (!LOOPBACK_HOSTS.has(target.hostname)) return undefined;
  if (options.excludeOrigins?.includes(target.origin)) return undefined;
  const issResult = readOAuthCallbackIss(target.searchParams);
  if (!issResult.ok) return undefined;
  const code = target.searchParams.get("code")?.trim();
  if (!code) return undefined;
  const state = target.searchParams.get("state")?.trim();
  return {
    code,
    ...(state ? { state } : {}),
    ...(issResult.iss !== undefined ? { iss: issResult.iss } : {}),
  };
}

/** Validates an untrusted IPC payload registering an in-app MCP sign-in expectation. */
export function parseMcpOAuthExpectation(
  raw: unknown,
): RakazoDesktopMcpSignInExpectation | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (!isMcpOAuthServerId(record.serverId)) return undefined;
  if (
    typeof record.state !== "string" ||
    record.state.length === 0 ||
    record.state.length > MAX_OAUTH_PARAM_LENGTH
  ) {
    return undefined;
  }
  if (
    typeof record.expectedIssuer !== "string" ||
    record.expectedIssuer.length === 0 ||
    record.expectedIssuer.length > MAX_OAUTH_PARAM_LENGTH
  ) {
    return undefined;
  }
  if (typeof record.issRequired !== "boolean") return undefined;
  return {
    serverId: record.serverId,
    state: record.state,
    expectedIssuer: record.expectedIssuer,
    issRequired: record.issRequired,
  };
}

type StoredExpectation = { expectation: RakazoDesktopMcpSignInExpectation; expiresAt: number };

/** Per-window registry of active MCP sign-in expectations checked before popup teardown. */
export function createMcpOAuthExpectationStore(now: () => number = Date.now) {
  const byOwner = new WeakMap<object, Map<string, StoredExpectation>>();

  const prune = (entries: Map<string, StoredExpectation>, currentTime: number) => {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= currentTime) entries.delete(key);
    }
  };

  return {
    set(owner: object, expectation: RakazoDesktopMcpSignInExpectation) {
      const currentTime = now();
      let entries = byOwner.get(owner);
      if (!entries) {
        entries = new Map();
        byOwner.set(owner, entries);
      }
      prune(entries, currentTime);
      entries.delete(expectation.serverId);
      while (entries.size >= MAX_MCP_EXPECTATIONS_PER_OWNER) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      entries.set(expectation.serverId, {
        expectation,
        expiresAt: currentTime + MCP_EXPECTATION_TTL_MS,
      });
    },
    get(owner: object, serverId: string): RakazoDesktopMcpSignInExpectation | undefined {
      const entries = byOwner.get(owner);
      const entry = entries?.get(serverId);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        entries?.delete(serverId);
        return undefined;
      }
      return entry.expectation;
    },
    clear(owner: object, serverId: string, state?: string) {
      const entries = byOwner.get(owner);
      const entry = entries?.get(serverId);
      if (!entry) return;
      if (state !== undefined && entry.expectation.state !== state) return;
      entries?.delete(serverId);
    },
  };
}

export const mcpOAuthExpectations = createMcpOAuthExpectationStore();

export type PopupOAuthCaptureDecision =
  | { action: "allow" }
  | { action: "ignore"; preventDefault: boolean }
  | {
      action: "capture";
      preventDefault: true;
      channel: "desktop.mcpBrowser.callback";
      payload: RakazoDesktopMcpOAuthCallback;
    }
  | {
      action: "capture";
      preventDefault: true;
      channel: "desktop.oauth.callback";
      payload: RakazoDesktopOAuthCallback;
    };

function parsedUrl(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

/**
 * Decides whether a popup navigation/redirect should be captured, ignored without tearing
 * down the active sign-in, or allowed to continue normally.
 *
 * When an MCP sign-in expectation is registered for the server, `state` and decoded `iss`
 * (`===`) are validated BEFORE closing the popup or reporting any code or refusal.
 */
export function capturePopupOAuthCallback(input: {
  url: string;
  appOrigin: string | null;
  frameName: string;
  mcpServerId: string | null;
  expectation?: RakazoDesktopMcpSignInExpectation;
}): PopupOAuthCaptureDecision {
  const { url, appOrigin, frameName, mcpServerId, expectation } = input;
  const target = parsedUrl(url);
  const isAppCallbackRoute = Boolean(
    target &&
      appOrigin !== null &&
      target.origin === appOrigin &&
      target.pathname === MCP_OAUTH_CALLBACK_PATH,
  );
  if (mcpServerId !== null && appOrigin !== null) {
    const mcpCallback =
      mcpOAuthCallbackFrom(url, appOrigin) ??
      (target?.origin === appOrigin ? undefined : mcpLoopbackRefusalFrom(url));
    if (mcpCallback) {
      if (
        expectation &&
        (mcpCallback.state !== expectation.state ||
          !matchesOAuthCallbackIss(mcpCallback.iss, expectation))
      ) {
        return {
          action: "ignore",
          preventDefault: isAppCallbackRoute || mcpCallback.state === expectation.state,
        };
      }
      return {
        action: "capture",
        preventDefault: true,
        channel: "desktop.mcpBrowser.callback",
        payload: { serverId: mcpServerId, ...mcpCallback },
      };
    }
    // Block malformed or duplicate-`iss` navigations to the app callback route while an
    // expectation is active, without closing the popup or aborting the active sign-in.
    if (expectation && isAppCallbackRoute) {
      return { action: "ignore", preventDefault: true };
    }
  }
  const callback = oauthCallbackFrom(url, {
    frameName,
    excludeOrigins: appOrigin !== null ? [appOrigin] : [],
  });
  if (!callback) {
    // Ignore duplicate-`iss` loopback callbacks targeting this active attempt without teardown.
    if (
      mcpServerId !== null &&
      expectation &&
      target &&
      (target.protocol === "http:" || target.protocol === "https:") &&
      LOOPBACK_HOSTS.has(target.hostname) &&
      target.origin !== appOrigin &&
      target.searchParams.getAll("state").length === 1 &&
      target.searchParams.get("state") === expectation.state &&
      !readOAuthCallbackIss(target.searchParams).ok
    ) {
      return { action: "ignore", preventDefault: true };
    }
    return { action: "allow" };
  }
  if (
    mcpServerId !== null &&
    expectation &&
    (callback.state !== expectation.state || !matchesOAuthCallbackIss(callback.iss, expectation))
  ) {
    return { action: "ignore", preventDefault: callback.state === expectation.state };
  }
  return {
    action: "capture",
    preventDefault: true,
    channel: "desktop.oauth.callback",
    payload: callback,
  };
}
