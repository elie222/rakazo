import { createHash } from "node:crypto";

/** The call's id, derived from the approved tool call so a retried step finds the same call. */
export function callIdFor(effectKey: string): string {
  const hex = createHash("sha256").update(`place_call:${effectKey}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
