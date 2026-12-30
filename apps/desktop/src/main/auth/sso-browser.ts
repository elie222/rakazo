import { createHash, randomBytes } from "node:crypto";
import type { RakazoDesktopSsoAttempt, RakazoDesktopSsoResult } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { mintToken } from "@rakazo/core/node/opaque-token";
import { getLogger } from "@rakazo/logging";
import { bestEffort } from "@rakazo/logging/best-effort";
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
  const name = pair.slice(0, equals).trim();
  if (!name) return null;
  const attributes = new Map<string, string>();
  for (const part of parts) {
    const [key = "", ...value] = part.trim().split("=");
    attributes.set(key.toLowerCase(), value.join("="));
  }
  const rawMaxAge = attributes.get("max-age")?.trim();
  const hasMaxAge = rawMaxAge !== undefined && /^-?\d+$/.test(rawMaxAge);
  const maxAge = hasMaxAge ? Number(rawMaxAge) : Number.NaN;
  const expires = attributes.has("expires") ? Date.parse(attributes.get("expires")!) : Number.NaN;
  const ends = (hasMaxAge && maxAge <= 0) || (!hasMaxAge && expires <= Date.now());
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
      expirationDate: hasMaxAge
        ? Date.now() / 1000 + maxAge
        : Number.isFinite(expires)
          ? expires / 1000
          : undefined,
    },
  };
}

async function applyCookieChange(
  cookies: WebContents["session"]["cookies"],
  origin: string,
  change: CookieChange,
  active: () => boolean,
) {
  const next = "set" in change ? change.set : undefined;
  const name = "set" in change ? change.set.name : change.remove.name;
  const target = new URL(origin);
  if (next) target.pathname = next.path;
  const url = target.pathname === "/" ? origin : target.href;
  const read = async () => {
    const matches = await cookies.get({ url, name });
    if (!next) return matches;
    const domain = next.domain ?? target.hostname;
    return matches.filter(
      (cookie) =>
        cookie.path === next.path &&
        cookie.domain?.replace(/^\./, "") === domain.replace(/^\./, ""),
    );
  };
  const before = await read();
  if (!active()) return null;
  if (next) await cookies.set({ url, ...next });
  else await cookies.remove(url, name);
  // Electron cannot abort a cookie write. Undo only changes still owned by this attempt.
  return async () => {
    const current = await read();
    if (next ? current[0]?.value !== next.value : current.length > 0) return;
    if (!before.length && next) await cookies.remove(url, name);
    for (const cookie of before) {
      await cookies.set({
        url,
        name,
        value: cookie.value,
        path: cookie.path,
        domain: cookie.hostOnly ? undefined : cookie.domain,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        sameSite: cookie.sameSite,
        expirationDate: cookie.expirationDate,
      });
    }
  };
}

/** Every `Set-Cookie` line the sign-in set on the browser, or null when the server refuses the code. */
export type SessionExchange = (
  origin: string,
  code: string,
  verifier: string,
  sender?: WebContents,
) => Promise<string[] | null>;

/** What `fetch` and Chromium's `net.fetch` share: an address, and the response it brings. */
type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Swaps the one-time code the return carries for the cookies the server set on the browser. */
export function sessionExchange(
  fetcher: FetchLike,
  headersFor?: (url: string, sender?: WebContents) => Record<string, string>,
): SessionExchange {
  return async (origin, code, verifier, sender) => {
    const url = new URL(EXCHANGE_PATH, origin).href;
    const response = await fetcher(url, {
      method: "POST",
      // Electron sends default-session cookies even without an Origin, which fails CSRF
      // checks on returning installs. Only the code and verifier authenticate this request.
      credentials: "omit",
      // Never follow an access-proxy redirect with configured custom headers attached.
      redirect: "manual",
      headers: { ...headersFor?.(url, sender), "content-type": "application/json" },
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
    const verifier = mintToken();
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

  const cancel: IpcHandler<"desktop.sso.cancel"> = async (event, nonce) => {
    for (const [key, attempt] of attempts) {
      if (attempt.webContents === event.sender && (nonce === undefined || nonce === key))
        attempt.stop();
    }
    // Email sign-in writes through Chromium, outside the browser exchange queue.
    await writes.get(event.sender.session);
  };

  // Only cookie changes and their rollback share a critical section. Exchanges run independently.
  const writes = new WeakMap<WebContents["session"], Promise<boolean | undefined>>();
  const settleSession = async (
    nonce: string,
    attempt: Attempt,
    code: string,
  ): Promise<boolean | "SESSION_INSTALL_FAILED"> => {
    try {
      const setCookies = await exchange(
        attempt.origin,
        code,
        attempt.verifier,
        attempt.webContents,
      );
      if (setCookies === null || attempts.get(nonce) !== attempt) return false;
      const session = attempt.webContents.session;
      const previous = writes.get(session) ?? Promise.resolve();
      const write = bestEffort(
        "install desktop sign-in session",
        previous.then(() => installSession(session.cookies, nonce, attempt, setCookies)),
      );
      writes.set(session, write);
      if (await write) return true;
      if (attempts.get(nonce) !== attempt) return false;
      getLogger().warn("Could not install desktop sign-in cookies");
      return "SESSION_INSTALL_FAILED";
    } catch {
      return false;
    }
  };

  const installSession = async (
    cookies: WebContents["session"]["cookies"],
    nonce: string,
    attempt: Attempt,
    setCookies: string[],
  ): Promise<boolean> => {
    if (attempts.get(nonce) !== attempt) return false;
    const undo: Array<() => Promise<void>> = [];
    try {
      for (const line of setCookies) {
        const change = cookieChangeFrom(line);
        if (change === null) continue;
        const restore = await applyCookieChange(
          cookies,
          attempt.origin,
          change,
          () => attempts.get(nonce) === attempt,
        );
        if (!restore) break;
        undo.push(restore);
        if (attempts.get(nonce) !== attempt) break;
      }
      if (attempts.get(nonce) === attempt) return true;
    } catch {
      // A later rejected cookie must not leave an earlier session installed.
    }
    for (const restore of undo.reverse())
      await bestEffort("restore desktop sign-in cookie", restore());
    return false;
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
      const outcome =
        link.error === null &&
        link.code !== null &&
        (await settleSession(link.nonce, attempt, link.code));
      const signedIn = outcome === true;
      if (!signedIn)
        page.searchParams.set("error", link.error ?? (outcome || "INVALID_SIGN_IN_CODE"));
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
