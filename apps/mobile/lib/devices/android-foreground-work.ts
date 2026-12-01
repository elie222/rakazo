import { ANDROID_DEVICE_AUTHORIZATION_HEADER } from "@rakazo/contracts/android-device-enrollment";
import {
  anySignal,
  cancelResponseBody,
  createRefreshCoalescer,
  errorStatus,
  isConnectionFailure,
} from "@rakazo/core";
import { fetch as nativeFetch } from "expo/fetch";
import { AppState, Platform } from "react-native";
import type { ApiRequestContext } from "../api/api";
import {
  captureApiRequestContext,
  currentApiBase,
  selectedSpaceId,
  subscribeApiBase,
  subscribeSpaceSelection,
} from "../api/api";
import { bindAndroidWorkStream, subscribeRosterOpened } from "../api/roster-signals";
import { fetchServer, serverHeadersForUrl } from "../api/server-headers";
import {
  currentReadySessionGeneration,
  currentSessionGeneration,
  subscribeSessionGeneration,
} from "../api/session";
import { passwordResetCapabilities } from "../auth/api-auth";
import { subscribeAppState } from "../platform/app-foreground";
import { reportMobileError } from "../platform/monitoring";
import {
  readAndroidPairing,
  readAndroidPending,
  readAndroidSettings,
  subscribeAndroidPairing,
} from "./android-device-settings";

type Pending = NonNullable<Awaited<ReturnType<typeof readAndroidPending>>>;
let pending: { value: Pending; signal: AbortSignal } | undefined;

/** A reference belongs only to the current foreground connection and expires on its server deadline. */
export function currentAndroidForegroundWork(): Pending | null {
  if (!pending) return null;
  if (pending.signal.aborted || Date.parse(pending.value.deadline) <= Date.now()) {
    pending = undefined;
    return null;
  }
  return pending.value;
}

function current(context: ApiRequestContext) {
  return (
    AppState.currentState === "active" &&
    context.apiBase === currentApiBase() &&
    context.sessionGeneration === currentSessionGeneration() &&
    context.sessionGeneration === currentReadySessionGeneration() &&
    context.headers["x-rakazo-space-id"] === selectedSpaceId()
  );
}

function reportFailure(
  message: "Android foreground pairing setup failed" | "Android pending work read failed",
  error: unknown,
) {
  const status = errorStatus(error);
  if (status === 401 || status === 403 || status === 404 || isConnectionFailure(error))
    return false;
  // Native storage, network and parser errors can include credentials, URLs or response data.
  const http = status !== undefined && status >= 100 && status < 600 ? ` (HTTP ${status})` : "";
  reportMobileError(new Error(`${message}${http}`), "rpc.transport");
  return true;
}

/** The ordinary foreground holder remains available immediately, even while pairing storage loads. */
export function watchAndroidForegroundWork(): () => void {
  if (Platform.OS !== "android") return () => {};
  let visit = new AbortController();
  let release: (() => void) | undefined;
  let retryOnOpen = false;
  let reportedSetupFailure = false;
  let boundPairing: Awaited<ReturnType<typeof readAndroidPairing>>;
  let refusedToken: string | undefined;
  let accessGeneration = 0;

  function identityChanged() {
    boundPairing = undefined;
    refusedToken = undefined;
    reset();
  }

  function reset() {
    retryOnOpen = false;
    visit.abort();
    release?.();
    release = undefined;
    visit = new AbortController();
    if (AppState.currentState !== "active" || !selectedSpaceId()) return;
    const owner = visit.signal;
    void bind(owner).then(
      () => {
        if (!owner.aborted) reportedSetupFailure = false;
      },
      (error: unknown) => {
        if (owner.aborted) return;
        // Retry on the next ordinary stream opening, including after a suppressed network error.
        retryOnOpen = true;
        if (!reportedSetupFailure)
          reportedSetupFailure = reportFailure("Android foreground pairing setup failed", error);
      },
    );
  }

  async function bind(owner: AbortSignal) {
    const scope = await captureApiRequestContext();
    const eligible = () => !owner.aborted && current(scope);
    if (!eligible() || !scope.headers.authorization) return;
    if (!(await passwordResetCapabilities()).androidDeviceEnrollment || !eligible()) return;
    const settings = await readAndroidSettings();
    if (!settings || !eligible()) return;
    const pairing = await readAndroidPairing(settings);
    if (!pairing || !eligible()) return;
    boundPairing = pairing;

    release = bindAndroidWorkStream((context, connection) => {
      if (
        !eligible() ||
        !current(context) ||
        connection.aborted ||
        pairing.token === refusedToken ||
        context.headers.authorization !== scope.headers.authorization
      )
        return;
      const signal = anySignal([owner, connection]);
      const forget = () => {
        if (pending?.signal === signal) pending = undefined;
      };
      let reportedReadFailure = false;
      const refresh = createRefreshCoalescer(async () => {
        forget();
        if (signal.aborted || !eligible()) return;
        const reference = await readAndroidPending(context, pairing, signal);
        reportedReadFailure = false;
        if (
          !signal.aborted &&
          eligible() &&
          reference &&
          Date.parse(reference.deadline) > Date.now()
        ) {
          pending = { value: reference, signal };
        }
      });
      signal.addEventListener(
        "abort",
        () => {
          refresh.dispose();
          forget();
        },
        { once: true },
      );
      const reconcile = () => {
        if (pairing.token === refusedToken) return;
        void refresh.invalidate().catch((error: unknown) => {
          if (!reportedReadFailure && !signal.aborted && eligible())
            reportedReadFailure = reportFailure("Android pending work read failed", error);
        });
      };
      return {
        fetch: async (url, init) => {
          if (
            url !== `${context.apiBase}/rpc/notifications/subscribe` ||
            signal.aborted ||
            !eligible()
          ) {
            throw new Error("Android subscription is no longer current");
          }
          const headers = new Headers(serverHeadersForUrl(url, context.apiBase));
          new Headers(init.headers).forEach((value, key) => {
            headers.set(key, value);
          });
          headers.set(ANDROID_DEVICE_AUTHORIZATION_HEADER, `Bearer ${pairing.token}`);
          const openingAccess = accessGeneration;
          const response = await nativeFetch(url, {
            method: "POST",
            headers,
            body: typeof init.body === "string" ? init.body : undefined,
            redirect: "error",
            credentials: "omit",
            signal,
          });
          if (
            (response.status === 401 || response.status === 403) &&
            !signal.aborted &&
            eligible()
          ) {
            cancelResponseBody(response);
            // A confirmation can finish while the old request is still being refused.
            if (openingAccess !== accessGeneration) {
              reset();
              return response;
            }
            // Ask once without device proof. The ordinary stream keeps its own refusal/backoff.
            refusedToken = pairing.token;
            return fetchServer(url, init, context.apiBase);
          }
          // An opening connection reconciles work missed in the background or during a disconnect.
          if (response.ok && response.body && !signal.aborted) reconcile();
          return response;
        },
        refresh: reconcile,
      };
    });
  }
  const stop = [
    subscribeRosterOpened(() => {
      if (retryOnOpen) reset();
    }),
    subscribeAppState(reset),
    subscribeApiBase(identityChanged),
    subscribeSessionGeneration(identityChanged),
    subscribeSpaceSelection(identityChanged),
    subscribeAndroidPairing((change, deviceId) => {
      if (change === "paired") return identityChanged();
      if (boundPairing?.deviceId !== deviceId) return;
      if (change === "revoked") return reset();
      accessGeneration++;
      if (refusedToken === boundPairing.token) identityChanged();
    }),
  ];
  reset();
  return () => {
    for (const unsubscribe of stop) unsubscribe();
    visit.abort();
    release?.();
  };
}
