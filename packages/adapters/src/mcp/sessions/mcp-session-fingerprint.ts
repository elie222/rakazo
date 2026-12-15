// Sign only for these process-local caches. The key cannot be exported or persisted.
let key: Promise<CryptoKey> | undefined;
function sessionKey() {
  key ??= crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  return key;
}

export async function mcpSessionFingerprint(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.sign("HMAC", await sessionKey(), Buffer.from(value));
}

export async function matchesMcpSession(signature: ArrayBuffer, value: string): Promise<boolean> {
  return crypto.subtle.verify("HMAC", await sessionKey(), signature, Buffer.from(value));
}
