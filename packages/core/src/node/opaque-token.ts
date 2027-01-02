import { createHash, randomBytes } from "node:crypto";
import { secretEquals } from "@rakazo/core/node/secret-equals";

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** A fresh 256-bit bearer token in base64url, after an optional recognizable prefix. */
export function mintToken(prefix = ""): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

/** What a bearer token is stored and looked up as: its SHA-256 in lowercase hex. */
export function hashToken(token: string): string {
  return sha256Hex(token);
}

export function tokenMatches(token: string, storedHash: string): boolean {
  return secretEquals(hashToken(token), storedHash);
}
