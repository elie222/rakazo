import { LOCAL_SIGNUP_COOKIE, localSignupKey } from "@rakazo/core/node/local-signup";
import type { Session } from "electron";

const AUTH_PATH = "/api/auth";

/** Remove the old port-blind cookie. The new key never enters session storage. */
export async function prepareLocalSignup(
  value: Pick<Session, "cookies">,
  localWebUrl: string,
  stackToken: string | null,
) {
  const origin = new URL(localWebUrl).origin;
  await value.cookies.remove(origin + AUTH_PATH, LOCAL_SIGNUP_COOKIE);
  return stackToken ? { origin, key: localSignupKey(stackToken) } : undefined;
}

export type LocalSignup = Awaited<ReturnType<typeof prepareLocalSignup>>;

/** A redirect can carry the previous request's Cookie header, even across ports. */
export function applyLocalSignup(
  headers: Record<string, string>,
  url: string,
  signup: LocalSignup,
) {
  const name = Object.keys(headers).find((key) => key.toLowerCase() === "cookie") ?? "Cookie";
  const prefix = `${LOCAL_SIGNUP_COOKIE}=`;
  const cookies = (headers[name] ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith(prefix));
  if (signup) {
    const target = new URL(url);
    if (
      target.origin === signup.origin &&
      (target.pathname === AUTH_PATH || target.pathname.startsWith(`${AUTH_PATH}/`))
    ) {
      cookies.push(prefix + signup.key);
    }
  }
  if (cookies.length) headers[name] = cookies.join("; ");
  else delete headers[name];
}
