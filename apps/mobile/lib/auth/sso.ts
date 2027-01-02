import { t } from "@lingui/core/macro";
import { MOBILE_SSO_RETURN_URLS, SIGNUP_SURFACE_HEADER } from "@rakazo/contracts";
import { Platform } from "react-native";
import { authHeaders, currentApiBase, fetchMobileJson } from "../api/api";
import { clearSpace } from "../api/api-server";
import {
  currentSessionGeneration,
  replaceSessionTokenIfCurrent,
  rotateSessionTokenIfCurrent,
} from "../api/session";
import { authErrorText, authResponseErrorText, sessionSaveErrorText } from "../api/user-error";
import { openInAppAuthSession } from "../platform/browser-auth";
import { reportMobileError } from "../platform/monitoring";

let inFlight = false;

/** Better Auth Expo proxy transfers the state cookie into the native auth browser. */
export async function continueWithSso(
  action: "sign-in" | "link" | "reauthenticate" = "sign-in",
  provider = "oidc",
): Promise<boolean> {
  if (inFlight) return false;
  inFlight = true;
  try {
    const apiBase = currentApiBase();
    const generation = currentSessionGeneration();
    const requireCurrentSession = () => {
      if (apiBase !== currentApiBase() || generation !== currentSessionGeneration())
        throw new Error(t`Could not continue`);
    };
    const [signInReturn, accountReturn] = MOBILE_SSO_RETURN_URLS;
    const callbackURL = action === "sign-in" ? signInReturn : accountReturn;
    const headers = action === "sign-in" ? {} : await authHeaders();
    requireCurrentSession();
    // Any app can register this scheme, so the return carries a code only this verifier redeems.
    const attempt = await fetchMobileJson<{ verifier?: string; challenge?: string }>(
      `${apiBase}/api/auth/exact-sign-in/start`,
      { method: "POST", headers: { origin: "rakazo://" } },
      {},
    );
    const { verifier, challenge } = attempt.body;
    if (!attempt.response.ok || attempt.invalidJson || !verifier || !challenge)
      throw new Error(
        authResponseErrorText(attempt.response.status, attempt.body, attempt.invalidJson),
      );
    const returnURL = `${callbackURL}?${new URLSearchParams({ challenge })}`;
    requireCurrentSession();
    const previous = action === "reauthenticate" ? await sessionUser(apiBase, headers) : undefined;
    // The token the server replaces is the one these requests carry; a second read could differ.
    const previousToken = headers.authorization?.slice("Bearer ".length) ?? "";
    if (action === "reauthenticate" && !previousToken) throw new Error(t`Could not continue`);
    requireCurrentSession();
    const { response, body, invalidJson } = await fetchMobileJson<{ url?: string; code?: string }>(
      `${apiBase}/api/auth/${action === "link" ? "link-social" : "sign-in/social"}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "rakazo://",
          "x-skip-oauth-proxy": "true",
          [SIGNUP_SURFACE_HEADER]: Platform.OS,
          ...headers,
        },
        body: JSON.stringify({
          provider,
          callbackURL: returnURL,
          errorCallbackURL: returnURL,
          disableRedirect: true,
          ...(action === "reauthenticate" ? { additionalData: { reauthenticate: true } } : {}),
        }),
      },
      {},
    );
    if (!response.ok || !body.url || invalidJson)
      throw new Error(authResponseErrorText(response.status, body, invalidJson));
    const authorization = new URL(body.url);
    if (authorization.protocol !== "https:" || !authorization.searchParams.get("state"))
      throw new Error(t`Could not continue`);
    const params = new URLSearchParams({ authorizationURL: authorization.href });
    const stateCookie = response.headers
      .get("set-cookie")
      ?.match(/(?:^|,\s*)(?:__Secure-)?better-auth\.oauth_state=([^;,]*)/)?.[1];
    if (stateCookie) {
      try {
        params.set("oauthState", decodeURIComponent(stateCookie));
      } catch {
        reportMobileError(
          new Error("Mobile SSO received malformed oauth_state cookie"),
          "mobile.auth",
          {
            stage: "start",
            reason: "invalid_oauth_state",
            action,
            provider,
          },
        );
        throw new Error(t`Could not continue`);
      }
    }
    const result = await openInAppAuthSession(
      `${apiBase}/api/auth/expo-authorization-proxy?${params}`,
      callbackURL,
    );
    if (result.type !== "success") return false;
    const callback = new URL(result.url);
    if (
      callback.protocol !== "rakazo:" ||
      callback.host !== new URL(callbackURL).host ||
      (callback.pathname && callback.pathname !== "/")
    ) {
      reportMobileError(
        new Error("Mobile SSO callback URL did not match return target"),
        "mobile.auth",
        {
          stage: "callback",
          reason: "callback_mismatch",
          action,
          provider,
        },
      );
      throw new Error(t`Could not continue`);
    }
    if (callback.searchParams.has("error"))
      throw new Error(
        authErrorText({ code: callback.searchParams.get("error") }, t`Could not continue`),
      );
    requireCurrentSession();
    if (action === "link") return true;
    const token = await exchangeCode(apiBase, callback.searchParams.get("code"), verifier, {
      action,
      provider,
    });
    requireCurrentSession();
    const user = await sessionUser(apiBase, { authorization: `Bearer ${token}` });
    if (!user || (action === "reauthenticate" && (!previous || previous !== user)))
      throw new Error(t`Could not continue`);
    requireCurrentSession();
    try {
      if (action === "sign-in" && !(await clearSpace()))
        throw new Error(t`Could not save your sign-in on this device. Try again.`);
      // The same account keeps its unsent messages and their cache, like a password change.
      if (action === "reauthenticate")
        return await rotateSessionTokenIfCurrent(generation, previousToken, token);
      return await replaceSessionTokenIfCurrent(generation, token);
    } catch (error) {
      throw new Error(sessionSaveErrorText(error));
    }
  } finally {
    inFlight = false;
  }
}

async function sessionUser(apiBase: string, headers: Record<string, string>): Promise<string> {
  const { response, body, invalidJson } = await fetchMobileJson<{ user?: { id?: string } }>(
    `${apiBase}/api/auth/get-session`,
    { headers: { origin: "rakazo://", ...headers } },
    {},
  );
  if (!response.ok || typeof body?.user?.id !== "string" || invalidJson)
    throw new Error(authResponseErrorText(response.status, body, invalidJson));
  return body.user.id;
}

async function exchangeCode(
  apiBase: string,
  code: string | null,
  verifier: string,
  context: { action: string; provider: string },
) {
  if (!code) {
    reportMobileError(new Error("Mobile SSO callback returned without code"), "mobile.auth", {
      stage: "callback",
      reason: "missing_code",
      ...context,
    });
    throw new Error(t`Sign-in did not return a session`);
  }
  const { response, body, invalidJson } = await fetchMobileJson<{ token?: string | null }>(
    `${apiBase}/api/auth/exact-sign-in/exchange`,
    {
      method: "POST",
      headers: { "content-type": "application/json", origin: "rakazo://" },
      body: JSON.stringify({ code, verifier }),
    },
    {},
  );
  if (!response.ok || invalidJson) {
    reportMobileError(
      new Error(`Mobile SSO code exchange failed (${response.status})`),
      "mobile.auth",
      {
        stage: "exchange",
        reason: invalidJson ? "invalid_json" : "exchange_failed",
        status: String(response.status),
        ...context,
      },
    );
    throw new Error(authResponseErrorText(response.status, body, invalidJson));
  }
  if (!body.token) {
    reportMobileError(
      new Error("Mobile SSO code exchange returned no session token"),
      "mobile.auth",
      {
        stage: "exchange",
        reason: "missing_token",
        ...context,
      },
    );
    throw new Error(t`Sign-in did not return a session`);
  }
  return body.token;
}
