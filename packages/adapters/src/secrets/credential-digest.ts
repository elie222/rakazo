import { createHash } from "node:crypto";

/**
 * A stable fingerprint of a held credential, so two copies can be compared and a
 * lookup key can be derived without keeping another plaintext. This is not a
 * password verifier: the credential stays encrypted at rest, and the digest must
 * be deterministic (no salt) and cheap enough for every read. A slow KDF would
 * make those comparisons fail or stall the process without protecting a stored
 * password.
 */
export function credentialDigest(value: string): string {
  // codeql[js/insufficient-password-hash]
  return createHash("sha256").update(value).digest("hex");
}
