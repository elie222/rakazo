import { createHmac, timingSafeEqual } from "node:crypto";

type Secret = string | Uint8Array;

/**
 * Constant-time equality for secrets, MACs and token hashes. A missing or different-length value
 * is false instead of the RangeError `timingSafeEqual` throws; length is already observable.
 */
export function secretEquals(supplied: Secret | null | undefined, expected: Secret): boolean {
  if (supplied === null || supplied === undefined) return false;
  const a = typeof supplied === "string" ? Buffer.from(supplied) : supplied;
  const b = typeof expected === "string" ? Buffer.from(expected) : expected;
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

/** Whether `signature` is `prefix` plus the lowercase hex HMAC-SHA256 of `payload` under `key`. */
export function verifyHexHmac(
  signature: string | null | undefined,
  key: Secret,
  payload: Secret,
  prefix = "",
): boolean {
  return secretEquals(
    signature,
    `${prefix}${createHmac("sha256", key).update(payload).digest("hex")}`,
  );
}
