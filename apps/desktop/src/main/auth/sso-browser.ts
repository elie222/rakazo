import { createHash, randomBytes } from "node:crypto";
import type { RakazoDesktopSsoAttempt, RakazoDesktopSsoResult } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { WebContents } from "electron";
import { t } from "../i18n.js";
import type { IpcHandler } from "../ipc/ipc.js";
import type { ParsedSsoLink } from "../windows/deep-link.js";

const ATTEMPT_TTL_MS = 10 * 60_000;
const NONCE = /^[a-zA-Z0-9_-]{1,64}$/;
const EXCHANGE_PATH = "/api/auth/exact-sign-in/exchange";
const SAME_SITE = {
  lax: "lax",
  strict: "strict",
  none: "no_restriction",
} as const;

/** What `session.cookies.set` takes, without the URL the cookie belongs to. */
type SessionCookie = {
  name: string;
  value: string;
  domain: string | undefined;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: "unspecified" | "no_restriction" | "lax" | "strict";
  expirationDate: number | undefined;
};

/** One `Set-Cookie` line the server sent, as the app's session stores it or drops it. */
type CookieChange = { set: SessionCookie } | { remove: { name: string } };

/**
 * Reads one `Set-Cookie` line. A cookie the line ends (`Max-Age=0`, or an expiry in the past)
 * is a removal, as when the server signs out an account it no longer offers.
 */
export function cookieChangeFrom(setCookie: string): CookieChange | null {
  const [pair = "", ...parts] = setCookie.split(";");
  const equals = pair.indexOf("=");
  if (equals <= 0) return null;
  const attributes = new Map<string, string>();
  for (const part of parts) {
    const [key = "", ...value] = part.trim().split("=");
    attributes.set(key.toLowerCase(), value.join("="));
  }
  const name = pair.slice(0, equals).trim();
  const maxAge = Number(attributes.get("max-age"));
  const expires = attributes.has("expires") ? Date.parse(attributes.get("expires")!) : Number.NaN;
  const ends =
    (attributes.has("max-age") && (!Number.isFinite(maxAge) || maxAge <= 0)) ||
    (!attributes.has("max-age") && expires <= Date.now());
  if (ends) return { remove: { name } };
  return {
    set: {
      name,
      value: pair.slice(equals + 1).trim(),
      domain: attributes.get("domain") || undefined,
      path: attributes.get("path") || "/",
      secure: attributes.has("secure"),
      httpOnly: attributes.has("httponly"),
      sameSite:
        SAME_SITE[attributes.get("samesite")?.toLowerCase() as keyof typeof SAME_SITE] ??
        "unspecified",
      expirationDate: attributes.has("max-age")
        ? Number.isFinite(maxAge)
          ? Date.now() / 1000 + maxAge
          : undefined
        : Number.isFinite(expires)
          ? expires / 1000
          : undefined,
    },
  };
}

/** Every `Set-Cookie` line the sign-in set on the browser, or null when the server refuses the code. */
export type SessionExchange = (
  origin: string,
  code: string,
  verifier: string,
) => Promise<string[] | null>;

/** What `fetch` and Chromium's `net.fetch` share: an address, and the response it brings. */
type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Swaps the one-time code the return carries for the cookies the server set on the browser. */
export function sessionExchange(fetcher: FetchLike): SessionExchange {
  return async (origin, code, verifier) => {
    const response = await fetcher(new URL(EXCHANGE_PATH, origin).href, {
      method: "POST",
      // Electron sends default-session cookies even without an Origin, which fails CSRF
      // checks on returning installs. Only the code and verifier authenticate this request.
      credentials: "omit",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, verifier }),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { setCookies?: unknown };
    return Array.isArray(body.setCookies) && body.setCookies.every(isString)
      ? body.setCookies
      : null;
  };
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

type Attempt = {
  completing: boolean;
  webContents: WebContents;
  origin: string;
  verifier: string;
  stop: () => void;
};

/** The page asking for a sign-in, which is also the page the return may land. */
function callerOrigin(event: Parameters<IpcHandler<"desktop.sso.open">>[0]): string {
  const origin = new URL(event.senderFrame?.url ?? "").origin;
  if (origin === "null") throw invalidRequest();
  return origin;
}

const invalidRequest = () => new ClientError("BAD_REQUEST", "Invalid sign-in request.");

/**
 * The `desktop.sso.prepare`, `desktop.sso.open` and `desktop.sso.cancel` handlers, and the return
 * the OS hands over as `rakazo://sso`. The provider's page runs in the user's browser, so its
 * passkey prompt can complete there. The return carries a one-time code rather than the session,
 * which only this app can swap for the cookies the server set on that browser: the verifier whose
 * hash rode on the return as a challenge never leaves the main process.
 */
export function createSsoHandlers(
  openExternal: (url: string) => Promise<unknown>,
  exchange: SessionExchange,
  reveal?: (sender: WebContents) => void,
) {
  const attempts = new Map<string, Attempt>();

  const prepare: IpcHandler<"desktop.sso.prepare"> = (event) => {
    const webContents = event.sender;
    const origin = callerOrigin(event);
    const nonce = randomBytes(12).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    let timer: NodeJS.Timeout | undefined;
    const attempt: Attempt = {
      completing: false,
      webContents,
      origin,
      verifier,
      stop: () => undefined,
    };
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
      throw invalidRequest();
    let authorization: URL;
    try {
      authorization = new URL(authorizationUrl);
    } catch {
      throw invalidRequest();
    }
    if (authorization.protocol !== "https:" || authorization.username || authorization.password)
      throw invalidRequest();
    // Only the page that prepared the attempt can open it, so no other page rides on its return.
    const attempt = attempts.get(nonce);
    if (!attempt || attempt.completing || attempt.webContents !== event.sender)
      throw invalidRequest();
    if (attempt.origin !== callerOrigin(event)) throw invalidRequest();
    for (const [key, other] of attempts)
      if (key !== nonce && other.webContents === event.sender) other.stop();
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

  const cancel: IpcHandler<"desktop.sso.cancel"> = (event, nonce) => {
    const attempt = typeof nonce === "string" ? attempts.get(nonce) : undefined;
    if (attempt?.webContents === event.sender) attempt.stop();
  };

  /** Applies every cookie the exchange hands back, in order, as the server set them on the browser. */
  const settleSession = async (nonce: string, attempt: Attempt, code: string): Promise<boolean> => {
    try {
      const setCookies = await exchange(attempt.origin, code, attempt.verifier);
      if (setCookies === null) return false;
      const { cookies } = attempt.webContents.session;
      for (const line of setCookies) {
        if (attempts.get(nonce) !== attempt) return false;
        const change = cookieChangeFrom(line);
        if (change === null) continue;
        if ("remove" in change) await cookies.remove(attempt.origin, change.remove.name);
        else await cookies.set({ url: attempt.origin, ...change.set });
      }
      return true;
    } catch {
      return false;
    }
  };

  /** Only an attempt still waiting for this nonce takes the return; any other is left alone. */
  const complete = async (link: ParsedSsoLink): Promise<void> => {
    const attempt = attempts.get(link.nonce);
    if (!attempt || attempt.completing || attempt.webContents.isDestroyed()) return;
    // Claim the callback once, but keep the attempt cancellable during the exchange.
    attempt.completing = true;
    try {
      let page: URL;
      try {
        page = new URL(link.returnTo);
      } catch {
        return;
      }
      if (page.origin !== attempt.origin) return;
      try {
        attempt.webContents.send("desktop.sso.callback", link.nonce);
      } catch {
        getLogger().warn("Could not notify the sign-in page of the browser return");
      }
      reveal?.(attempt.webContents);
      // The server names the provider's refusal beside the page to return to, and sets no session then.
      const signedIn =
        link.error === null &&
        link.code !== null &&
        (await settleSession(link.nonce, attempt, link.code));
      if (!signedIn) page.searchParams.set("error", link.error ?? "INVALID_SIGN_IN_CODE");
      const result: RakazoDesktopSsoResult = { nonce: link.nonce, url: page.href, signedIn };
      if (attempts.get(link.nonce) === attempt && !attempt.webContents.isDestroyed()) {
        attempt.webContents.send("desktop.sso.complete", result);
      }
    } finally {
      attempt.stop();
    }
  };

  const cancelAll = () => {
    for (const attempt of attempts.values()) attempt.stop();
  };
  return { prepare, open, cancel, complete, cancelAll };
}
