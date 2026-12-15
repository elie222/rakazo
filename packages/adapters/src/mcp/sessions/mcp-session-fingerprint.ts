import { createHmac, generateKeySync } from "node:crypto";

// Both session caches are process-local. Never persist a reusable digest of credentials.
const key = generateKeySync("hmac", { length: 256 });

export function mcpSessionFingerprint(value: string): Buffer {
  return createHmac("sha256", key).update(value).digest();
}
