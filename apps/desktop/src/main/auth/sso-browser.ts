import type { RakazoDesktopSsoResult } from "@rakazo/contracts";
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

/**
 * The session cookie among the ones the sign-in callback set, as the app's session stores it.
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

type Attempt = { webContents: WebContents; origin: string; stop: () => void };

/**
 * The `desktop.sso.open` and `desktop.sso.cancel` handlers, and the return the OS hands over as
 * `rakazo://sso`. The provider's page runs in the user's browser, so its passkey prompt can
 * complete there; the session comes back as the cookie the server set on that browser.
 */
export function createSsoHandlers(openExternal: (url: string) => Promise<unknown>) {
  const attempts = new Map<string, Attempt>();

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
    const origin = new URL(event.senderFrame?.url ?? "").origin;
    if (origin === "null") throw new Error("Invalid sign-in request.");
    for (const attempt of attempts.values()) attempt.stop();
    const webContents = event.sender;
    let timer: NodeJS.Timeout | undefined;
    const attempt: Attempt = { webContents, origin, stop: () => undefined };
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
    try {
      // The server keeps its OAuth state in the browser it sends to the provider, so that
      // browser must start the sign-in through the server's own hand-off.
      const handOff = new URL("/api/auth/expo-authorization-proxy", origin);
      handOff.searchParams.set("authorizationURL", authorization.href);
      await openExternal(handOff.href);
    } catch {
      stop();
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
    const cookie = link.cookie === null ? null : sessionCookieFrom(link.cookie);
    if (cookie !== null) {
      await attempt.webContents.session.cookies.set({ url: attempt.origin, ...cookie });
    }
    const result: RakazoDesktopSsoResult = { nonce: link.nonce, url: page.href };
    if (!attempt.webContents.isDestroyed()) {
      attempt.webContents.send("desktop.sso.complete", result);
    }
  };

  const cancelAll = () => {
    for (const attempt of attempts.values()) attempt.stop();
  };
  return { open, cancel, complete, cancelAll };
}
