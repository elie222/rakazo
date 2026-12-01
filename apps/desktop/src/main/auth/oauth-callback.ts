import type {
  RakazoDesktopMcpOAuthCallback,
  RakazoDesktopMcpSignInExpectation,
  RakazoDesktopOAuthCallback,
} from "@rakazo/contracts";
import { matchesOAuthCallbackIss, readOAuthCallbackIss } from "@rakazo/contracts";
import { isMcpOAuthServerId, mcpOAuthPopupServerId } from "../windows/window-open.js";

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

type SingleParamResult = { ok: true; value: string | undefined } | { ok: false };

function singleParam(params: URLSearchParams, name: string): SingleParamResult {
  const values = params.getAll(name);
  if (values.length > 1) return { ok: false };
  return { ok: true, value: values[0] };
}

function hasNonEmptyText(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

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
  const stateParam = singleParam(target.searchParams, "state");
  const codeParam = singleParam(target.searchParams, "code");
  const errorParam = singleParam(target.searchParams, "error");
  const errorDescriptionParam = singleParam(target.searchParams, "error_description");
  const issResult = readOAuthCallbackIss(target.searchParams);
  if (
    !stateParam.ok ||
    !codeParam.ok ||
    !errorParam.ok ||
    !errorDescriptionParam.ok ||
    !issResult.ok
  ) {
    return undefined;
  }
  if (!hasNonEmptyText(stateParam.value)) return undefined;
  const state = stateParam.value;
  const iss = issResult.iss !== undefined ? { iss: issResult.iss } : {};
  const hasCodeParam = target.searchParams.has("code");
  const hasErrorParam = target.searchParams.has("error");
  const hasErrorDescriptionParam = target.searchParams.has("error_description");
  if (hasCodeParam && (hasErrorParam || hasErrorDescriptionParam)) return undefined;
  if (hasCodeParam) {
    return hasNonEmptyText(codeParam.value) ? { code: codeParam.value, state, ...iss } : undefined;
  }
  // A refusal (the user declined, or the provider did) ends the sign-in too.
  return hasErrorParam && hasNonEmptyText(errorParam.value)
    ? { code: null, state, ...iss }
    : undefined;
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
  if (target.searchParams.has("code")) return undefined;
  const stateParam = singleParam(target.searchParams, "state");
  const errorParam = singleParam(target.searchParams, "error");
  const errorDescriptionParam = singleParam(target.searchParams, "error_description");
  const issResult = readOAuthCallbackIss(target.searchParams);
  if (!stateParam.ok || !errorParam.ok || !errorDescriptionParam.ok || !issResult.ok) {
    return undefined;
  }
  if (!hasNonEmptyText(stateParam.value) || !hasNonEmptyText(errorParam.value)) return undefined;
  const state = stateParam.value;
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
  const codeParam = singleParam(target.searchParams, "code");
  const stateParam = singleParam(target.searchParams, "state");
  const errorParam = singleParam(target.searchParams, "error");
  const errorDescriptionParam = singleParam(target.searchParams, "error_description");
  const issResult = readOAuthCallbackIss(target.searchParams);
  if (
    !codeParam.ok ||
    !stateParam.ok ||
    !errorParam.ok ||
    !errorDescriptionParam.ok ||
    !issResult.ok
  ) {
    return undefined;
  }
  if (
    target.searchParams.has("error") ||
    target.searchParams.has("error_description") ||
    !hasNonEmptyText(codeParam.value)
  ) {
    return undefined;
  }
  const state = stateParam.value;
  return {
    code: codeParam.value,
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
  if (typeof record.issRequired !== "boolean") return undefined;
  if (record.expectedIssuer === undefined) {
    if (record.issRequired) return undefined;
    return {
      serverId: record.serverId,
      state: record.state,
      issRequired: false,
    };
  }
  if (
    typeof record.expectedIssuer !== "string" ||
    record.expectedIssuer.length === 0 ||
    record.expectedIssuer.length > MAX_OAUTH_PARAM_LENGTH
  ) {
    return undefined;
  }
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
  const activePopups = new WeakMap<object, Map<string, object>>();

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
    clearAll(owner: object) {
      byOwner.delete(owner);
      activePopups.delete(owner);
    },
    setActivePopup(owner: object, serverId: string, popup: object) {
      let popups = activePopups.get(owner);
      if (!popups) {
        popups = new Map();
        activePopups.set(owner, popups);
      }
      popups.set(serverId, popup);
    },
    isActivePopup(owner: object, serverId: string, popup: object): boolean {
      return activePopups.get(owner)?.get(serverId) === popup;
    },
    clearActivePopup(owner: object, serverId: string, popup: object) {
      const popups = activePopups.get(owner);
      if (popups?.get(serverId) === popup) popups.delete(serverId);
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

function isMalformedLoopbackOAuthResponse(target: URL, expectedState: string): boolean {
  const params = target.searchParams;
  // Only inspect actual authorization responses carrying `code` or `error`, never
  // an authorize request to a local OAuth provider (which only carries `state`).
  if (!params.has("code") && !params.has("error")) return false;
  const mentionsExpectedState = params
    .getAll("state")
    .some((value) => value === expectedState || value.trim() === expectedState);
  const hasDuplicateParam =
    params.getAll("state").length > 1 ||
    params.getAll("code").length > 1 ||
    params.getAll("error").length > 1 ||
    params.getAll("error_description").length > 1 ||
    !readOAuthCallbackIss(params).ok;
  const hasMixedCodeAndError =
    params.has("code") && (params.has("error") || params.has("error_description"));
  return mentionsExpectedState || hasDuplicateParam || hasMixedCodeAndError;
}

function matchesPopupExpectationIss(
  iss: string | undefined,
  expectation: RakazoDesktopMcpSignInExpectation,
): boolean {
  if (expectation.expectedIssuer === undefined && !expectation.issRequired) return true;
  return matchesOAuthCallbackIss(iss, expectation);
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
          !matchesPopupExpectationIss(mcpCallback.iss, expectation))
      ) {
        return {
          action: "ignore",
          preventDefault:
            isAppCallbackRoute ||
            mcpCallback.state === expectation.state ||
            mcpCallback.state.trim() === expectation.state,
        };
      }
      return {
        action: "capture",
        preventDefault: true,
        channel: "desktop.mcpBrowser.callback",
        payload: { serverId: mcpServerId, ...mcpCallback },
      };
    }
    // Block malformed or duplicate-param navigations to the app callback route while an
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
    // Ignore malformed or duplicate-param loopback callbacks targeting this attempt without teardown.
    if (
      mcpServerId !== null &&
      expectation &&
      target &&
      (target.protocol === "http:" || target.protocol === "https:") &&
      LOOPBACK_HOSTS.has(target.hostname) &&
      target.origin !== appOrigin &&
      isMalformedLoopbackOAuthResponse(target, expectation.state)
    ) {
      return { action: "ignore", preventDefault: true };
    }
    return { action: "allow" };
  }
  if (
    mcpServerId !== null &&
    expectation &&
    (callback.state !== expectation.state || !matchesPopupExpectationIss(callback.iss, expectation))
  ) {
    return {
      action: "ignore",
      preventDefault:
        callback.state === expectation.state || callback.state?.trim() === expectation.state,
    };
  }
  return {
    action: "capture",
    preventDefault: true,
    channel: "desktop.oauth.callback",
    payload: callback,
  };
}

type PopupNavigationDetails = {
  preventDefault: () => void;
  url: string;
  isMainFrame?: boolean;
};

type PopupWindowLike = {
  isDestroyed: () => boolean;
  close: () => void;
  once: (event: "closed", listener: () => void) => void;
  webContents: {
    on: {
      (event: "will-redirect", listener: (details: PopupNavigationDetails) => void): void;
      (event: "will-navigate", listener: (details: PopupNavigationDetails) => void): void;
      (
        event: "did-start-navigation",
        listener: (details: { isMainFrame: boolean; url: string }) => void,
      ): void;
    };
  };
};

type OwnerWindowLike = {
  isDestroyed: () => boolean;
  webContents: {
    send: (channel: string, payload: unknown) => void;
  };
};

/**
 * Wires OAuth callback capture and expectation cleanup onto a sign-in popup window.
 * Each popup stays bound to its own attempt: an older popup navigating or closing can never
 * steal or erase a newer popup's expectation, while a genuinely reused active popup re-binds
 * only when it navigates to an authorization request carrying the new attempt's exact `state`.
 */
export function attachPopupOAuthCapture(input: {
  owner: OwnerWindowLike;
  popup: PopupWindowLike;
  appOrigin: string | null;
  frameName: string;
  expectations?: ReturnType<typeof createMcpOAuthExpectationStore>;
}) {
  const { owner, popup, appOrigin, frameName, expectations = mcpOAuthExpectations } = input;
  const mcpServerId = mcpOAuthPopupServerId(frameName);
  let boundState =
    mcpServerId !== null ? expectations.get(owner.webContents, mcpServerId)?.state : undefined;
  if (mcpServerId !== null) {
    expectations.setActivePopup(owner.webContents, mcpServerId, popup);
    popup.webContents.on("did-start-navigation", (details) => {
      if (!details.isMainFrame) return;
      if (!expectations.isActivePopup(owner.webContents, mcpServerId, popup)) return;
      const current = expectations.get(owner.webContents, mcpServerId);
      if (!current || current.state === boundState) return;
      const target = parsedUrl(details.url);
      if (!target) return;
      const states = target.searchParams.getAll("state");
      if (states.length === 1 && states[0] === current.state) {
        boundState = current.state;
      }
    });
    popup.once("closed", () => {
      expectations.clearActivePopup(owner.webContents, mcpServerId, popup);
      if (boundState !== undefined) {
        expectations.clear(owner.webContents, mcpServerId, boundState);
      }
    });
  }
  const capture = (details: PopupNavigationDetails) => {
    // will-redirect can fire for iframes; only the top-level callback counts.
    if (details.isMainFrame === false) return;
    const expectation =
      mcpServerId !== null ? expectations.get(owner.webContents, mcpServerId) : undefined;
    const decision = capturePopupOAuthCallback({
      url: details.url,
      appOrigin,
      frameName,
      mcpServerId,
      expectation,
    });
    if (decision.action === "allow") return;
    if (decision.preventDefault) details.preventDefault();
    if (decision.action === "ignore") return;
    if (mcpServerId !== null && expectation) {
      expectations.clear(owner.webContents, mcpServerId, expectation.state);
    }
    if (!owner.isDestroyed()) owner.webContents.send(decision.channel, decision.payload);
    if (!popup.isDestroyed()) popup.close();
  };
  popup.webContents.on("will-redirect", capture);
  popup.webContents.on("will-navigate", capture);
}
