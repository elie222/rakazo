import { t } from "@lingui/core/macro";
import type { DesktopSsoEvent, RakazoDesktop } from "@rakazo/contracts";
import { DESKTOP_SSO_EVENT_PATH, DESKTOP_SSO_RETURN_URL } from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { CLIENT_BUILD_HEADERS } from "../platform/client-build";
import { desktopBridge } from "../platform/desktop";
import type { Begin, SsoResult } from "./sso-flow";
import {
  authorizationTarget,
  cancelSsoFlow,
  registerSsoAttempt,
  returnedTarget,
  runSessionSsoFlow,
  SSO_TIMEOUT_MS,
} from "./sso-flow";

/** How Electron words a handler's rejection for the renderer, around the handler's own message. */
const IPC_WRAPPER = /^Error invoking remote method '[^']+': (?:Error: )?/;
/**
 * Desktop runs the provider's page in the user's browser, where its passkey prompt can complete.
 * A flow whose callback must run with this app's own cookies (linking a provider, signing in
 * again) keeps the popup that shares them. The popup also handles sign-in when the OS cannot
 * route the browser return to this app. Normal browsers use Better Auth's redirect.
 */
export async function runSsoFlow(
  begin: Begin,
  callbackURLs: readonly string[],
): Promise<SsoResult> {
  const sso = desktopBridge()?.sso;
  if (!sso) return runSessionSsoFlow(begin, callbackURLs);
  const callbacks = callbackURLs.map((url) => new URL(url, window.location.href));
  return signInThroughBrowser(sso, begin, callbacks);
}

/** Wait for any native cookie rollback before Chromium stores the next session. */
export async function beforeEmailSignIn() {
  const sso = desktopBridge()?.sso;
  if (!sso) return;
  cancelSsoFlow();
  await sso.cancel();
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
  const unregister = registerSsoAttempt(cancel);
  window.addEventListener("pagehide", cancel);
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      finish("desktop_sso_timed_out");
      reject(new Error(t`Could not continue`));
    }, SSO_TIMEOUT_MS);
  });
  let preparation: ReturnType<typeof sso.prepare> | undefined;
  let releaseCallback: (() => void) | undefined;
  let release: (() => void) | undefined;
  try {
    preparation = sso.prepare();
    const attempt = await Promise.race([preparation, cancellation, timeout]);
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
    if (result.error) {
      if (result.error.status === 429) outcome = "desktop_sso_rate_limited";
      return result;
    }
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
    if (
      returnedOutcome === "desktop_sso_return_failed" &&
      page.searchParams.get("error") === "account_not_linked"
    ) {
      finish("desktop_sso_account_not_linked");
      return { data: null, error: { code: "account_not_linked" } };
    }
    finish(returnedOutcome);
    window.location.assign(page.href);
    return result;
  } catch (error) {
    if (cancelled) return { data: null, error: null };
    throw error;
  } finally {
    unregister();
    clearTimeout(timer);
    window.removeEventListener("pagehide", cancel);
    finish(outcome);
    releaseCallback?.();
    release?.();
    // Cancellation or timeout can win before the native attempt returns its nonce.
    if (preparation)
      void bestEffort(
        "release desktop sign-in",
        preparation.then(
          ({ nonce }) => sso.cancel(nonce),
          () => undefined,
        ),
      );
  }
}
