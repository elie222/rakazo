import { createHash, randomBytes } from "node:crypto";
import type { RakazoDesktopSsoAttempt, RakazoDesktopSsoResult } from "@rakazo/contracts";
import type { WebContents } from "electron";
import { t } from "../i18n.js";
import type { IpcHandler } from "../ipc/ipc.js";
import type { ParsedSsoLink } from "../windows/deep-link.js";

const ATTEMPT_TTL_MS = 10 * 60_000;
const NONCE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAME_SITE = {
  lax: "lax",
  strict: "strict",
  none: "no_restriction",
} as const;
/** What `session.cookies.set` takes, without the URL the cookie belongs to. */
type SessionCookie = {
  name: string;
  value: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: "unspecified" | "no_restriction" | "lax" | "strict";
  expirationDate: number | undefined;
};

/** The session cookie among the ones the sign-in callback set, as the app's session stores it.
 * The server joins several `Set-Cookie` headers with `, `, and Better Auth's cookies carry no
 * `Expires`, so no single cookie contains a comma.
 */
export function sessionCookieFrom(setCookie: string): SessionCookie | null {
  const segment = setCookie
    .split(/,\s*/)
    .find((part) => /^(?:__Secure-)?better-auth\.session_token=/.test(part));
  if (segment === undefined) return null;
  const [pair = "", ...parts] = segment.split(";");
  const attributes = new Map<string, string>();
  for (const part of parts) {
    const [key = "", ...value] = part.trim().split("=");
    attributes.set(key.toLowerCase(), value.join("="));
  }
  const maxAge = Number(attributes.get("max-age"));
  return {
    name: pair.slice(0, pair.indexOf("=")),
    value: pair.slice(pair.indexOf("=") + 1),
    path: attributes.get("path") ?? "/",
    secure: attributes.has("secure"),
    httpOnly: attributes.has("httponly"),
    sameSite:
      SAME_SITE[attributes.get("samesite")?.toLowerCase() as keyof typeof SAME_SITE] ??
      "unspecified",
    expirationDate:
      attributes.has("max-age") && Number.isFinite(maxAge) ? Date.now() / 1000 + maxAge : undefined,
  };
}

/** Swaps the one-time code the return carries for the session cookie the server set on the
 * browser, as the app's session stores it. Null when the server refuses the code. */
export type SessionExchange = (
  origin: string,
  code: string,
  verifier: string,
) => Promise<string | null>;

const EXCHANGE_PATH = "/api/auth/exact-sign-in/exchange";
const exchangeSession: SessionExchange = async (origin, code, verifier) => {
  const response = await fetch(new URL(EXCHANGE_PATH, origin), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, verifier }),
  });
  if (!response.ok) return null;
  const body = (await response.json()) as { setCookie?: unknown };
  return typeof body.setCookie === "string" ? body.setCookie : null;
};

type Attempt = {
  webContents: WebContents;
  origin: string;
  verifier: string;
  stop: () => void;
};

/** The page asking for a sign-in, which is also the page the return may land. */
function callerOrigin(event: Parameters<IpcHandler<"desktop.sso.open">>[0]): string {
  const origin = new URL(event.senderFrame?.url ?? "").origin;
  if (origin === "null") throw new Error("Invalid sign-in request.");
  return origin;
}

/**
 * The `desktop.sso.prepare`, `desktop.sso.open` and `desktop.sso.cancel` handlers, and the return
 * the OS hands over as `rakazo://sso`. The provider's page runs in the user's browser, so its
 * passkey prompt can complete there. The return carries a one-time code rather than the session,
 * which only this app can swap for the cookie the server set on that browser: the verifier whose
 * hash rode on the return as a challenge never leaves the main process.
 */
export function createSsoHandlers(
  openExternal: (url: string) => Promise<unknown>,
  exchange: SessionExchange = exchangeSession,
) {
  const attempts = new Map<string, Attempt>();

  const prepare: IpcHandler<"desktop.sso.prepare"> = (event) => {
    const webContents = event.sender;
    const origin = callerOrigin(event);
    const nonce = randomBytes(12).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    let timer: NodeJS.Timeout | undefined;
    const attempt: Attempt = { webContents, origin, verifier, stop: () => undefined };
    const stop = () => {
      clearTimeout(timer);
      webContents.removeListener("destroyed", stop);
      webContents.removeListener("did-navigate", stop);
      if (attempts.get(nonce) === attempt) attempts.delete(nonce);
    };
    attempt.stop = stop;
    timer = setTimeout(stop, ATTEMPT_TTL_MS);
    timer.unref();
    webContents.once("destroyed", stop);
    webContents.once("did-navigate", stop);
    attempts.set(nonce, attempt);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    return { nonce, challenge } satisfies RakazoDesktopSsoAttempt;
  };

  const open: IpcHandler<"desktop.sso.open"> = async (event, authorizationUrl, nonce) => {
    if (
      typeof authorizationUrl !== "string" ||
      authorizationUrl.length > 16_384 ||
      typeof nonce !== "string" ||
      !NONCE.test(nonce)
    )
      throw new Error("Invalid sign-in request.");
    let authorization: URL;
    try {
      authorization = new URL(authorizationUrl);
    } catch {
      throw new Error("Invalid sign-in request.");
    }
    if (authorization.protocol !== "https:" || authorization.username || authorization.password)
      throw new Error("Invalid sign-in request.");
    // Only the page that prepared the attempt can open it, so no other page rides on its return.
    const attempt = attempts.get(nonce);
    if (attempt === undefined || attempt.webContents !== event.sender) {
      throw new Error("Invalid sign-in request.");
    }
    if (attempt.origin !== callerOrigin(event)) throw new Error("Invalid sign-in request.");
    for (const [key, other] of attempts) if (key !== nonce) other.stop();
    try {
      // The server keeps its OAuth state in the browser it sends to the provider, so that
      // browser must start the sign-in through the server's own hand-off.
      const handOff = new URL("/api/auth/expo-authorization-proxy", attempt.origin);
      handOff.searchParams.set("authorizationURL", authorization.href);
      await openExternal(handOff.href);
    } catch {
      attempt.stop();
      throw new Error(t("Could not open browser sign-in. Close other sign-in attempts and retry."));
    }
  };

  const cancel: IpcHandler<"desktop.sso.cancel"> = (_event, nonce) => {
    if (typeof nonce === "string") attempts.get(nonce)?.stop();
  };

  /** Only an attempt still waiting for this nonce takes the return; any other is left alone. */
  const complete = async (link: ParsedSsoLink): Promise<void> => {
    const attempt = attempts.get(link.nonce);
    if (attempt === undefined || attempt.webContents.isDestroyed()) return;
    attempt.stop();
    let page: URL;
    try {
      page = new URL(link.returnTo);
    } catch {
      return;
    }
    if (page.origin !== attempt.origin) return;
    // The server names the provider's refusal beside the page to return to, and sets no session then.
    if (link.error !== null) page.searchParams.set("error", link.error);
    else if (link.code !== null) {
      const setCookie = await exchange(attempt.origin, link.code, attempt.verifier);
      const cookie = setCookie === null ? null : sessionCookieFrom(setCookie);
      if (cookie === null) page.searchParams.set("error", "INVALID_SIGN_IN_CODE");
      else await attempt.webContents.session.cookies.set({ url: attempt.origin, ...cookie });
    }
    const result: RakazoDesktopSsoResult = { nonce: link.nonce, url: page.href };
    if (!attempt.webContents.isDestroyed()) {
      attempt.webContents.send("desktop.sso.complete", result);
    }
  };

  const cancelAll = () => {
    for (const attempt of attempts.values()) attempt.stop();
  };
  return { prepare, open, cancel, complete, cancelAll };
}
