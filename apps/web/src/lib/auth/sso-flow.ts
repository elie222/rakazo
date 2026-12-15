import { t } from "@lingui/core/macro";
import type { DesktopSsoEvent, RakazoDesktop } from "@rakazo/contracts";
import { DESKTOP_SSO_EVENT_PATH, DESKTOP_SSO_RETURN_URL } from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { CLIENT_BUILD_HEADERS } from "../platform/client-build";
import { desktopBridge } from "../platform/desktop";

type SsoResult = {
  data: { url?: string } | null;
  error: { message?: string; code?: string } | null;
};
type Begin = (disableRedirect: boolean, callbackURL: (url: string) => string) => Promise<SsoResult>;

export const SSO_CALLBACK_PATH = "/sso/callback";
const SSO_CHANNEL = "rakazo-sso-oauth";
const SSO_TIMEOUT_MS = 5 * 60_000;
/** How Electron words a handler's rejection for the renderer, around the handler's own message. */
const IPC_WRAPPER = /^Error invoking remote method '[^']+': (?:Error: )?/;
let cancelActiveAttempt: (() => void) | undefined;

/** The callback runs before session routing, including failed authentication. */
export function completeSsoCallback(): boolean {
  if (window.location.pathname !== SSO_CALLBACK_PATH) return false;
  const params = new URLSearchParams(window.location.search);
  const nonce = params.get("nonce");
  const returnTo = params.get("returnTo");
  if (!nonce || !returnTo) return true;
  let target: URL;
  try {
    target = new URL(returnTo);
  } catch {
    return true;
  }
  if (target.origin !== window.location.origin || target.pathname === SSO_CALLBACK_PATH)
    return true;
  const error = params.get("error");
  if (error) target.searchParams.set("error", error);
  const channel = new BroadcastChannel(`${SSO_CHANNEL}:${nonce}`);
  channel.postMessage({
    type: error ? "sso-error" : "sso-complete",
    nonce,
    url: target.href,
  });
  channel.close();
  window.close();
  return true;
}

/** Stops a desktop sign-in still open, so it cannot finish after the page moved on. */
export function cancelSsoFlow(): void {
  cancelActiveAttempt?.();
}

/** The provider's authorization page; only an HTTPS provider may host one. */
function authorizationTarget(result: SsoResult): URL {
  let target: URL;
  try {
    target = new URL(result.data?.url ?? "");
  } catch {
    throw new Error(t`Could not continue`);
  }
  if (target.protocol !== "https:" && target.origin !== window.location.origin)
    throw new Error(t`Could not continue`);
  return target;
}

/** The app page a finished sign-in names, when it is one this flow may end on. */
function returnedTarget(href: string, callbacks: readonly URL[]): URL | null {
  let returned: URL;
  try {
    returned = new URL(href);
  } catch {
    return null;
  }
  if (returned.origin !== window.location.origin) return null;
  return callbacks.some(
    (callback) => callback.origin === returned.origin && callback.pathname === returned.pathname,
  )
    ? returned
    : null;
}

/**
 * Desktop runs the provider's page in the user's browser, where its passkey prompt can complete.
 * A flow whose callback must run with this app's own cookies (linking a provider, signing in
 * again) keeps the popup that shares them. The popup also handles sign-in when the OS cannot
 * route the browser return to this app. Normal browsers use Better Auth's redirect.
 */
export async function runSsoFlow(
  begin: Begin,
  callbackURLs: readonly string[],
  options: { appSession?: boolean } = {},
): Promise<SsoResult> {
  const desktop = desktopBridge();
  if (!desktop) return begin(false, (url) => url);
  const callbacks = callbackURLs.map((url) => new URL(url, window.location.href));
  if (desktop.sso && !options.appSession)
    return signInThroughBrowser(desktop.sso, begin, callbacks);
  const nonce = newClientId();
  const callbackURL = (url: string) => {
    const callback = new URL(SSO_CALLBACK_PATH, window.location.origin);
    callback.searchParams.set("nonce", nonce);
    callback.searchParams.set("returnTo", new URL(url, window.location.href).href);
    return callback.href;
  };
  // Subscribe before opening the popup, as completion can arrive immediately.
  // Like MCP OAuth, this channel survives provider COOP navigation.
  const channel = new BroadcastChannel(`${SSO_CHANNEL}:${nonce}`);
  let popup: Window | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  let rejectCancellation: (error: Error) => void = () => undefined;
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject;
  });
  const cancel = () => {
    cancelled = true;
    channel.onmessage = null;
    clearTimeout(timer);
    popup?.close();
    rejectCancellation(new Error("SSO attempt replaced"));
  };
  cancelActiveAttempt?.();
  cancelActiveAttempt = cancel;
  try {
    popup = window.open("about:blank", SSO_CHANNEL, "popup,width=560,height=720");
    if (!popup) throw new Error(t`Could not continue`);
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(t`Could not continue`)), SSO_TIMEOUT_MS);
    });
    const result = await Promise.race([begin(true, callbackURL), cancellation, timeout]);
    if (result.error) return result;
    const target = authorizationTarget(result);
    popup.location.href = target.href;
    // COOP can sever the handle while authentication continues. Retrying
    // cancels this wait; a closed handle is never a success signal.
    await Promise.race([
      new Promise<void>((resolve) => {
        channel.onmessage = (event: MessageEvent) => {
          const message: unknown = event.data;
          if (!message || typeof message !== "object") return;
          if (!("nonce" in message) || message.nonce !== nonce) return;
          if (
            !("type" in message) ||
            (message.type !== "sso-complete" && message.type !== "sso-error") ||
            !("url" in message) ||
            typeof message.url !== "string"
          )
            return;
          const returned = returnedTarget(message.url, callbacks);
          if (!returned) return;
          window.location.assign(returned.href);
          resolve();
        };
      }),
      cancellation,
      timeout,
    ]);
    return result;
  } catch (error) {
    if (cancelled) return { data: null, error: null };
    throw error;
  } finally {
    if (cancelActiveAttempt === cancel) cancelActiveAttempt = undefined;
    clearTimeout(timer);
    channel.onmessage = null;
    channel.close();
    if (!cancelled) popup?.close();
  }
}

async function reportSso(attempt: string, name: DesktopSsoEvent, at: number) {
  await window.fetch(DESKTOP_SSO_EVENT_PATH, {
    method: "POST",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    keepalive: true,
    headers: { ...CLIENT_BUILD_HEADERS, "content-type": "application/json" },
    body: JSON.stringify({ attempt, name, at }),
  });
}

/**
 * The desktop app prepares the attempt and keeps the verifier that answers its challenge, so
 * this page cannot swap the one-time code the return carries. The app swaps it for the session
 * the browser was given, then hands back the page to open. Only a return for this attempt
 * counts, so a late one from another cannot sign this page in.
 */
async function signInThroughBrowser(
  sso: NonNullable<RakazoDesktop["sso"]>,
  begin: Begin,
  callbacks: readonly URL[],
): Promise<SsoResult> {
  const measurementId = newClientId();
  // Keep the observed order even when keepalive requests arrive out of order.
  let last = 0;
  const report = (name: DesktopSsoEvent) => {
    last = Math.max(Date.now(), last + 1);
    return bestEffort("report desktop sign-in stage", reportSso(measurementId, name, last));
  };
  void report("desktop_sso_started");
  let outcome: DesktopSsoEvent = "desktop_sso_setup_failed";
  let finished = false;
  const finish = (name: DesktopSsoEvent) => {
    if (finished) return;
    finished = true;
    void report(name);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  let rejectCancellation: (error: Error) => void = () => undefined;
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject;
  });
  const cancel = () => {
    if (finished) return;
    cancelled = true;
    finish("desktop_sso_cancelled");
    rejectCancellation(new Error("SSO attempt replaced"));
  };
  cancelActiveAttempt?.();
  cancelActiveAttempt = cancel;
  window.addEventListener("pagehide", cancel);
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      finish("desktop_sso_timed_out");
      reject(new Error(t`Could not continue`));
    }, SSO_TIMEOUT_MS);
  });
  let nonce: string | undefined;
  let releaseCallback: (() => void) | undefined;
  let release: (() => void) | undefined;
  try {
    const attempt = await Promise.race([sso.prepare(), cancellation, timeout]);
    ({ nonce } = attempt);
    releaseCallback = sso.onCallback?.((returnedNonce) => {
      if (returnedNonce === attempt.nonce) void report("desktop_sso_callback_received");
    });
    // Subscribe before the browser opens, as the return can arrive at any time.
    const destinations = new Set<string>();
    const returned = new Promise<{ page: URL; outcome: DesktopSsoEvent }>((resolve) => {
      release = sso.onComplete((result) => {
        if (result.nonce !== attempt.nonce) return;
        const page = returnedTarget(result.url, callbacks);
        if (!page) return;
        const error = page.searchParams.get("error");
        if (result.signedIn ?? error === null) {
          resolve({ page, outcome: "desktop_sso_completed" });
          return;
        }
        // An older shell cannot distinguish a refusal from an error already on the destination.
        const ambiguous = result.signedIn === undefined && destinations.has(page.href);
        const signIn = new URL("/sign-in", page.origin);
        signIn.search = page.search;
        resolve({
          page: returnedTarget(signIn.href, callbacks) ?? page,
          outcome: ambiguous
            ? "desktop_sso_return_ambiguous"
            : error === "INVALID_SIGN_IN_CODE"
              ? "desktop_sso_invalid_code"
              : "desktop_sso_return_failed",
        });
      });
    });
    const callbackURL = (url: string) => {
      const callback = new URL(DESKTOP_SSO_RETURN_URL);
      callback.searchParams.set("nonce", attempt.nonce);
      const destination = new URL(url, window.location.href).href;
      destinations.add(destination);
      callback.searchParams.set("returnTo", destination);
      callback.searchParams.set("challenge", attempt.challenge);
      return callback.href;
    };
    const result = await Promise.race([begin(true, callbackURL), cancellation, timeout]);
    if (result.error) return result;
    const target = authorizationTarget(result);
    // The app's own reason for not opening the browser is for the person, unlike the way Electron
    // wraps it for the renderer.
    outcome = "desktop_sso_handoff_failed";
    const notOpened = sso.open(target.href, attempt.nonce).then(
      () => null,
      (error: unknown) => ({
        message: error instanceof Error ? error.message.replace(IPC_WRAPPER, "") : "",
      }),
    );
    const failure = await Promise.race([notOpened, cancellation, timeout]);
    if (failure !== null) return { data: null, error: failure };
    const { page, outcome: returnedOutcome } = await Promise.race([
      returned,
      cancellation,
      timeout,
    ]);
    if (!sso.onCallback) void report("desktop_sso_callback_received");
    finish(returnedOutcome);
    window.location.assign(page.href);
    return result;
  } catch (error) {
    if (cancelled) return { data: null, error: null };
    throw error;
  } finally {
    if (cancelActiveAttempt === cancel) cancelActiveAttempt = undefined;
    clearTimeout(timer);
    window.removeEventListener("pagehide", cancel);
    finish(outcome);
    releaseCallback?.();
    release?.();
    // After success the app holds no attempt any more; after anything else, none may linger.
    if (nonce !== undefined) void sso.cancel(nonce);
  }
}
