import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { resolveEncryptionKey } from "@rakazo/core/node/secrets-guard";

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Whether `token` is the call's current media secret. */
export function phoneCallTokenMatches(token: string, storedHash: string): boolean {
  const given = Buffer.from(hashToken(token), "hex");
  const stored = Buffer.from(storedHash, "hex");
  return given.length === stored.length && timingSafeEqual(given, stored);
}

/**
 * The media secret of a call's first stream and of every return from a takeover. It is the same
 * each time, so every answer that brings the AI back opens the same stream, in whatever order they
 * arrive, and a stream still proves itself once its call was deleted.
 */
export function callToken(callId: string): string {
  return createHmac("sha256", resolveEncryptionKey())
    .update(`phone-call:${callId}`)
    .digest("base64url");
}

/** The call's id, derived from the approved tool call so a retried step finds the same call. */
export function callIdFor(effectKey: string): string {
  const hex = createHash("sha256").update(`place_call:${effectKey}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
