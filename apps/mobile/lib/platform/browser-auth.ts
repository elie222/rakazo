import { t } from "@lingui/core/macro";
import { bestEffort } from "@rakazo/logging/best-effort";

type AuthSessionResult = { type: "success"; url: string } | { type: "cancel" };

export type SystemAuthBrowser = {
  openURL: (url: string) => Promise<unknown>;
  onUrl: (listener: (url: string) => void) => () => void;
  onAppState: (listener: (state: string) => void) => () => void;
  openFallbackAuthSession: (
    url: string,
    redirectUrl: string,
  ) => Promise<{ type: string; url?: string }>;
};

const OAUTH_TIMEOUT_MS = 10 * 60_000;
/** Allow an incoming deep-link event to arrive right after the app returns to the foreground. */
const FOREGROUND_CANCEL_GRACE_MS = 1_500;

const pendingCallbacks = new Map<string, number>();
let activeCancel: (() => void) | null = null;

function callbackKey(url: string): string | null {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/$/, "")}`;
  } catch {
    return null;
  }
}

function trackPendingCallback(key: string): () => void {
  pendingCallbacks.set(key, (pendingCallbacks.get(key) ?? 0) + 1);
  return () => {
    const next = (pendingCallbacks.get(key) ?? 1) - 1;
    if (next <= 0) pendingCallbacks.delete(key);
    else pendingCallbacks.set(key, next);
  };
}

/** True while an in-flight system-browser auth session is waiting for this deep link. */
export function isPendingSystemAuthCallback(url: string): boolean {
  const key = callbackKey(url);
  return key !== null && pendingCallbacks.has(key);
}

async function defaultSystemAuthBrowser(): Promise<SystemAuthBrowser> {
  const { AppState, Linking } = await import("react-native");
  return {
    openURL: (url) => Linking.openURL(url),
    onUrl: (listener) => {
      const sub = Linking.addEventListener("url", ({ url }) => listener(url));
      return () => sub.remove();
    },
    onAppState: (listener) => {
      const sub = AppState.addEventListener("change", listener);
      return () => sub.remove();
    },
    openFallbackAuthSession: async (url, redirectUrl) => {
      const { openAuthSessionAsync } = await import("expo-web-browser").catch(() => {
        throw new Error(t`Could not continue`);
      });
      return openAuthSessionAsync(url, redirectUrl);
    },
  };
}

/**
 * Opens an OAuth/SSO URL in the user's real default browser so existing browser sessions
 * (e.g. GitHub, Google, Okta) are reused, and waits for the custom-scheme callback deep link.
 * Falls back to the in-app auth session only if the system refuses to open the default browser.
 */
export async function openSystemAuthSession(
  authorizationUrl: string,
  callbackUrl: string,
  options?: { signal?: AbortSignal; browser?: SystemAuthBrowser },
): Promise<AuthSessionResult> {
  const signal = options?.signal;
  if (signal?.aborted) return { type: "cancel" };
  const expectedKey = callbackKey(callbackUrl);
  if (!expectedKey) throw new Error(t`Could not continue`);
  const browser = options?.browser ?? (await defaultSystemAuthBrowser());
  if (signal?.aborted) return { type: "cancel" };

  let resolveCallback!: (result: AuthSessionResult) => void;
  let settled = false;
  let leftApp = false;
  let cancelGraceTimer: ReturnType<typeof setTimeout> | null = null;

  const done = new Promise<AuthSessionResult>((resolve) => {
    resolveCallback = resolve;
  });

  const untrack = trackPendingCallback(expectedKey);
  // Cancel any earlier in-flight system-browser session so two callers never race on the same callback.
  activeCancel?.();

  const finish = (result: AuthSessionResult) => {
    if (settled) return;
    settled = true;
    if (activeCancel === cancelCurrent) activeCancel = null;
    clearTimeout(timeoutTimer);
    if (cancelGraceTimer !== null) clearTimeout(cancelGraceTimer);
    unsubscribeUrl();
    unsubscribeAppState();
    signal?.removeEventListener("abort", onAbort);
    untrack();
    resolveCallback(result);
  };

  const cancelCurrent = () => finish({ type: "cancel" });
  activeCancel = cancelCurrent;
  const onAbort = cancelCurrent;
  const timeoutTimer = setTimeout(() => finish({ type: "cancel" }), OAUTH_TIMEOUT_MS);

  const unsubscribeUrl = browser.onUrl((url) => {
    if (callbackKey(url) !== expectedKey) return;
    finish({ type: "success", url });
  });

  const unsubscribeAppState = browser.onAppState((nextState) => {
    if (nextState !== "active") {
      leftApp = true;
      if (cancelGraceTimer !== null) {
        clearTimeout(cancelGraceTimer);
        cancelGraceTimer = null;
      }
      return;
    }
    if (!leftApp) return;
    if (cancelGraceTimer !== null) clearTimeout(cancelGraceTimer);
    cancelGraceTimer = setTimeout(() => finish({ type: "cancel" }), FOREGROUND_CANCEL_GRACE_MS);
  });

  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await browser.openURL(authorizationUrl);
  } catch {
    finish({ type: "cancel" });
    if (signal?.aborted) return { type: "cancel" };
    // Fall back to the in-app auth session if the system refuses to open the default browser.
    const fallback = await browser.openFallbackAuthSession(authorizationUrl, callbackUrl);
    return fallback.type === "success" && typeof fallback.url === "string"
      ? { type: "success", url: fallback.url }
      : { type: "cancel" };
  }

  return await done;
}

/**
 * Opens an OS-bound in-app auth session (`ASWebAuthenticationSession` / Chrome Custom Tabs).
 * Used when the callback must stay bound to this app (SSO bearer cookie) or when browser cookies
 * are not needed (`ephemeral: true`, e.g. browser passkeys and billing checkout).
 */
export async function openInAppAuthSession(
  url: string,
  callbackUrl: string,
  options?: { ephemeral?: boolean; fallbackToExternal?: boolean },
): Promise<AuthSessionResult> {
  const browser = await bestEffort("load web browser", import("expo-web-browser"));
  if (!browser) {
    if (options?.fallbackToExternal) {
      const { Linking } = await import("react-native");
      await Linking.openURL(url);
      return { type: "cancel" };
    }
    throw new Error(t`Could not continue`);
  }
  const result = await browser.openAuthSessionAsync(
    url,
    callbackUrl,
    options?.ephemeral ? { preferEphemeralSession: true } : undefined,
  );
  return result.type === "success" ? { type: "success", url: result.url } : { type: "cancel" };
}
