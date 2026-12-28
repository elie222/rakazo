import { createCipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";

/** What a browser hands out for one device. The keys are base64url, as the browser gives them. */
export type WebPushSubscription = { endpoint: string; p256dh: string; auth: string };

const RECORD_SIZE = 4096;

/** Encrypts one message so only the subscribed browser can read it (RFC 8291, aes128gcm). */
export function encryptWebPush(
  subscription: Pick<WebPushSubscription, "p256dh" | "auth">,
  plaintext: string,
): Uint8Array<ArrayBuffer> {
  const browserKey = Buffer.from(subscription.p256dh, "base64url");
  const sender = createECDH("prime256v1");
  const senderKey = sender.generateKeys();
  const salt = randomBytes(16);
  const secret = hkdf(
    sender.computeSecret(browserKey),
    Buffer.from(subscription.auth, "base64url"),
    Buffer.concat([Buffer.from("WebPush: info\0"), browserKey, senderKey]),
    32,
  );
  const cipher = createCipheriv(
    "aes-128-gcm",
    hkdf(secret, salt, "Content-Encoding: aes128gcm\0", 16),
    hkdf(secret, salt, "Content-Encoding: nonce\0", 12),
  );
  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(RECORD_SIZE);
  return Buffer.concat([
    salt,
    recordSize,
    Buffer.from([senderKey.length]),
    senderKey,
    cipher.update(plaintext, "utf8"),
    // Marks the last record, with no padding.
    cipher.update(Buffer.from([2])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

function hkdf(key: Buffer, salt: Buffer, info: string | Buffer, length: number): Buffer {
  return Buffer.from(hkdfSync("sha256", key, salt, info, length));
}
