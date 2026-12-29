import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Fast, non-scrypt password hasher for integration and E2E test harnesses.
 * Production always uses Better Auth's built-in scrypt.
 */
export const fastTestPasswordHasher = {
  async hash(password: string): Promise<string> {
    const salt = randomBytes(16).toString("hex");
    const digest = createHash("sha256").update(`${salt}:${password}`).digest("hex");
    return `${salt}:${digest}`;
  },
  async verify({ hash, password }: { hash: string; password: string }): Promise<boolean> {
    const sep = hash.indexOf(":");
    if (sep === -1) return false;
    const salt = hash.slice(0, sep);
    const hex = hash.slice(sep + 1);
    if (hex.length !== 64) return false;
    const expected = Buffer.from(hex, "hex");
    const actual = createHash("sha256").update(`${salt}:${password}`).digest();
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  },
};
