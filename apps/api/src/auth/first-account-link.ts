import { createHmac, timingSafeEqual } from "node:crypto";

const linkLifetimeMs = 15 * 60 * 1000;

function sign(secret: string, expires: string): string {
  return createHmac("sha256", secret)
    .update(`rakazo:first-account:v1:${expires}`)
    .digest("base64url");
}

export function firstAccountLink(origin: string, secret: string, now = Date.now()): URL {
  const expires = String(now + linkLifetimeMs);
  const url = new URL("/sign-up", origin);
  url.hash = `setup=${expires}.${sign(secret, expires)}`;
  return url;
}

export function validFirstAccountToken(secret: string, token: string, now = Date.now()): boolean {
  if (token.length !== 57 || !/^\d{13}\.[A-Za-z0-9_-]{43}$/.test(token)) return false;
  const expires = token.slice(0, 13);
  const signature = token.slice(14);
  if (Number(expires) <= now || Number(expires) > now + linkLifetimeMs) return false;
  return timingSafeEqual(Buffer.from(signature), Buffer.from(sign(secret, expires)));
}
