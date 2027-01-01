import { createHmac } from "node:crypto";
import { secretEquals } from "@rakazo/core/node/secret-equals";

/**
 * A key for one purpose: HMAC-SHA256 of `label` under `root`. The label is used exactly as given,
 * since every existing label must keep deriving the key it derives today.
 */
export function deriveKey(root: string | Uint8Array, label: string): Buffer {
  return createHmac("sha256", root).update(label).digest();
}

type Schema<T> = { safeParse(input: unknown): { success: true; data: T } | { success: false } };

/**
 * A value carried as `base64url(JSON).base64url(HMAC-SHA256(key, that first part))`. `verify`
 * returns the value only when the MAC matches, the schema accepts it and `expiresAt`, when it
 * names a time in milliseconds, is still ahead.
 */
export function signedToken<T>(
  key: string | Uint8Array,
  schema: Schema<T>,
  expiresAt: (value: T) => number | undefined,
) {
  const mac = (encoded: string) => createHmac("sha256", key).update(encoded).digest();
  return {
    sign(value: T): string {
      const encoded = Buffer.from(JSON.stringify(value)).toString("base64url");
      return `${encoded}.${mac(encoded).toString("base64url")}`;
    },
    verify(token: string, now = Date.now()): T | null {
      const [encoded, signature, extra] = token.split(".");
      if (!encoded || !signature || extra !== undefined) return null;
      if (!secretEquals(Buffer.from(signature, "base64url"), mac(encoded))) return null;
      let parsed: ReturnType<Schema<T>["safeParse"]>;
      try {
        parsed = schema.safeParse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
      } catch {
        return null;
      }
      if (!parsed.success) return null;
      const expiry = expiresAt(parsed.data);
      return expiry === undefined || expiry > now ? parsed.data : null;
    },
  };
}
