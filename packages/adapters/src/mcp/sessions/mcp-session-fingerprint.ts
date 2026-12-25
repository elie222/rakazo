import type { RemoteMcpOptions } from "../remote-mcp.js";

// Sign only for these process-local caches. The key cannot be exported or persisted.
let key: Promise<CryptoKey> | undefined;
function sessionKey() {
  if (!key) {
    const pending = crypto.subtle
      .generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])
      .catch((error) => {
        if (key === pending) key = undefined;
        throw error;
      });
    key = pending;
  }
  return key;
}

export async function mcpSessionFingerprint(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.sign("HMAC", await sessionKey(), Buffer.from(value));
}

export async function mcpCacheKey(value: string): Promise<string> {
  return Buffer.from(await mcpSessionFingerprint(value)).toString("hex");
}

export async function matchesMcpSession(signature: ArrayBuffer, value: string): Promise<boolean> {
  return crypto.subtle.verify("HMAC", await sessionKey(), signature, Buffer.from(value));
}

/** Identity of a reusable session: the run-scope plus everything that decided
 * how the session was opened, so rotated credentials or a changed policy never
 * reuse a session opened as someone or somewhere else. */
export async function remoteMcpSessionKey(
  options: RemoteMcpOptions & { sessionScope: string },
): Promise<string> {
  return JSON.stringify([
    options.sessionScope,
    options.endpoint,
    options.allowPrivateEndpoint === true,
    options.elicitation === true,
    options.headers && Object.keys(options.headers).length > 0
      ? await mcpCacheKey(JSON.stringify(options.headers))
      : null,
  ]);
}
