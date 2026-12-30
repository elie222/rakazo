import { createHash } from "node:crypto";
import { secretEquals } from "@rakazo/core/node/secret-equals";

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Whether `token` is the call's current media secret. */
export function phoneCallTokenMatches(token: string, storedHash: string): boolean {
  return secretEquals(Buffer.from(hashToken(token), "hex"), Buffer.from(storedHash, "hex"));
}

/** The call's id, derived from the approved tool call so a retried step finds the same call. */
export function callIdFor(effectKey: string): string {
  const hex = createHash("sha256").update(`place_call:${effectKey}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
