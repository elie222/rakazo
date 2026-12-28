import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { PROVIDER_UNREACHABLE } from "@rakazo/contracts";
import { ClientError, deadlineSignal } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { vaultProvider } from "../providers/credential/configured.js";
import { readBodyCapped } from "../web/web-ssrf.js";
import { CredentialProviderError } from "./vault-provider.js";

export { CredentialProviderError } from "./vault-provider.js";

/**
 * Client of the external credential provider protocol, version 1 (docs/external-credentials.md):
 * HMAC-signed requests, signed responses that echo the connection, user and nonce, and AES-GCM
 * payloads keyed per request. Any answer that is not exactly right is treated as no answer.
 */

const RESPONSE_MAX_BYTES = 64 * 1024;
const TIMEOUT_MS = 10_000;
// Enumerating a catalog or rechecking a collection may need several local CLI calls.
const COLLECTION_TIMEOUT_MS = 20_000;
const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");

/** One paired provider as the client uses it. `key` is the 32-byte master key. */
export type ProviderPairing = {
  connectionId: string;
  userId: string;
  origin: string;
  key: Buffer;
};

export type PayloadScope = {
  kind: "catalog" | "fill" | "code" | "save";
  connectionId: string;
  itemId: string;
  origin: string;
  nonce: string;
};

function hkdf(key: Buffer, salt: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", key, salt, Buffer.from(info), 32));
}

export function providerRequestKey(key: Buffer): Buffer {
  return hkdf(key, Buffer.alloc(0), "ecp1 req");
}

export function providerResponseKey(key: Buffer): Buffer {
  return hkdf(key, Buffer.alloc(0), "ecp1 res");
}

/** Strict base64url without padding: anything that does not re-encode to itself is refused. */
export function decodeBase64Url(text: string): Buffer | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  const bytes = Buffer.from(text, "base64url");
  return bytes.toString("base64url") === text ? bytes : undefined;
}

/** A key for one request, salted with its nonce: "ecp1 enc" for answers, "ecp1 save" for a new login. */
function requestKey(key: Buffer, nonce: string, info: "ecp1 enc" | "ecp1 save"): Buffer {
  const salt = decodeBase64Url(nonce);
  if (salt?.length !== 16) throw new Error("bad nonce");
  return hkdf(key, salt, info);
}

function sha256Hex(body: string | Buffer): string {
  return body.length === 0 ? EMPTY_SHA256 : createHash("sha256").update(body).digest("hex");
}

export function canonicalRequest(
  method: string,
  path: string,
  ts: string,
  nonce: string,
  body: string,
): string {
  return ["req", method, path, ts, nonce, sha256Hex(body)].join("\n");
}

export function signProviderRequest(key: Buffer, canonical: string): string {
  return createHmac("sha256", providerRequestKey(key)).update(canonical).digest("hex");
}

export function signProviderResponse(
  key: Buffer,
  requestNonce: string,
  status: number,
  body: Buffer | string,
): string {
  return createHmac("sha256", providerResponseKey(key))
    .update(["res", requestNonce, String(status), sha256Hex(body)].join("\n"))
    .digest("hex");
}

function payloadAad(scope: PayloadScope): Buffer {
  return Buffer.from(
    [scope.kind, scope.connectionId, scope.itemId, scope.origin, scope.nonce].join("\n"),
  );
}

/** What binds a sealed login to its save request. */
export type SaveScope = { connectionId: string; origin: string; requestId: string; nonce: string };

function saveLoginAad(scope: SaveScope): Buffer {
  return Buffer.from(["save-req", scope.connectionId, scope.origin, scope.requestId].join("\n"));
}

/** Encrypts a new login's values for one save request, under a key only that request's nonce opens. */
export function sealSaveLogin(
  key: Buffer,
  scope: SaveScope,
  plaintext: string,
  iv: Buffer = randomBytes(12),
): string {
  const cipher = createCipheriv("aes-256-gcm", requestKey(key, scope.nonce, "ecp1 save"), iv);
  cipher.setAAD(saveLoginAad(scope));
  const sealed = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, sealed, cipher.getAuthTag()]).toString("base64url");
}

/** Encrypts a payload as a provider does; the client only opens them (and tests seal them). */
export function sealProviderPayload(
  key: Buffer,
  scope: PayloadScope,
  plaintext: string,
  iv: Buffer = randomBytes(12),
): string {
  const cipher = createCipheriv("aes-256-gcm", requestKey(key, scope.nonce, "ecp1 enc"), iv);
  cipher.setAAD(payloadAad(scope));
  const sealed = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, sealed, cipher.getAuthTag()]).toString("base64url");
}

export function openProviderPayload(key: Buffer, scope: PayloadScope, payload: string): string {
  const bytes = decodeBase64Url(payload);
  if (!bytes || bytes.length < 12 + 16) throw new Error("bad payload");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    requestKey(key, scope.nonce, "ecp1 enc"),
    bytes.subarray(0, 12),
  );
  decipher.setAAD(payloadAad(scope));
  decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  return Buffer.concat([
    decipher.update(bytes.subarray(12, bytes.length - 16)),
    decipher.final(),
  ]).toString("utf8");
}

/** What the person pastes into the provider's pair command; shown once, never logged. */
export function providerPairingString(pairing: Omit<ProviderPairing, "origin">): string {
  return `ecp1.${pairing.connectionId}.${pairing.userId}.${pairing.key.toString("base64url")}`;
}

/** Whether an id fits the pairing string and the protocol's id rules. */
export function pairableUserId(userId: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(userId);
}

/**
 * The origin as the protocol and the allowlist compare it: scheme, lower-case host and a
 * non-default port, nothing else. HTTP is allowed, since a provider listens on a private address.
 */
export function canonicalProviderOrigin(text: string): string | undefined {
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/")
    return undefined;
  return url.origin;
}

/**
 * Providers the deployment names for this person, from RAKAZO_CREDENTIAL_PROVIDER_ORIGINS:
 * comma- or space-separated entries, each `origin` (anyone here may connect it) or
 * `origin@userId+userId` (only those people). Unset or empty hides the feature.
 */
export function credentialProviderOriginsFor(
  userId: string,
  value = process.env.RAKAZO_CREDENTIAL_PROVIDER_ORIGINS,
): string[] {
  const origins = new Set<string>();
  for (const entry of (value ?? "").split(/[\s,]+/).filter(Boolean)) {
    const at = entry.lastIndexOf("@");
    const bound = at > entry.indexOf("://") + 2;
    const name = bound ? entry.slice(0, at) : entry;
    const origin = vaultProvider(name)?.id ?? canonicalProviderOrigin(name);
    if (!origin) {
      getLogger().warn("credential provider origin ignored");
      continue;
    }
    if (
      bound &&
      !entry
        .slice(at + 1)
        .split("+")
        .includes(userId)
    )
      continue;
    origins.add(origin);
  }
  return [...origins];
}

/** The provider could not be read: down, not paired, or its answer was not a catalog. */
export class ProviderUnreachableError extends ClientError {
  constructor(
    readonly reason: CredentialProviderError["reason"],
    tokenAuth = false,
  ) {
    super(
      // A direct vault read failed, but the client can still reach this server.
      tokenAuth ? "UNPROCESSABLE_CONTENT" : "SERVICE_UNAVAILABLE",
      reason === "too_many_items"
        ? "Use a vault with at most 500 website logins."
        : tokenAuth
          ? "The vault could not be read. Check the service account token and try again."
          : "The provider didn't answer. Check that it is running and paired.",
      PROVIDER_UNREACHABLE,
    );
    this.name = "ProviderUnreachableError";
  }
}

function statusClass(status: number | undefined): string {
  if (status === undefined) return "network";
  if (status === 200) return "ok";
  if (status === 401) return "unauthorized";
  if (status === 403) return "not_available";
  if (status === 429) return "rate_limited";
  return status >= 500 ? "unavailable" : "other";
}

function sameHex(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Sends one signed request and returns the opened payload of a verified 200 (undefined when the
 * answer has none). Throws CredentialProviderError on anything else. Logs only the connection,
 * the outcome class and the time taken.
 */
export async function callCredentialProvider(
  pairing: ProviderPairing,
  request: {
    method: "GET" | "POST";
    path: "/v1/health" | "/v1/catalog" | "/v1/collection" | "/v1/fill" | "/v1/code" | "/v1/save";
    /** A body made from the request's nonce, for a value sealed to this request alone. */
    body?: string | ((nonce: string) => string);
    payload?: Omit<PayloadScope, "connectionId" | "nonce">;
  },
  options: {
    fetch?: typeof fetch;
    signal?: AbortSignal;
    now?: () => number;
    collection?: boolean;
  } = {},
): Promise<string | undefined> {
  const started = performance.now();
  const nonce = randomBytes(16).toString("base64url");
  const body = (typeof request.body === "function" ? request.body(nonce) : request.body) ?? "";
  const ts = String((options.now ?? Date.now)());
  const headers: Record<string, string> = {
    "x-ecp-connection": pairing.connectionId,
    "x-ecp-ts": ts,
    "x-ecp-nonce": nonce,
    "x-ecp-sig": signProviderRequest(
      pairing.key,
      canonicalRequest(request.method, request.path, ts, nonce, body),
    ),
  };
  if (request.method === "POST") headers["content-type"] = "application/json";
  let status: number | undefined;
  let outcome: string | undefined;
  try {
    const timeout =
      options.collection || request.payload?.kind === "catalog"
        ? COLLECTION_TIMEOUT_MS
        : TIMEOUT_MS;
    const signal = deadlineSignal(timeout, options.signal);
    const response = await (options.fetch ?? fetch)(`${pairing.origin}${request.path}`, {
      method: request.method,
      headers,
      ...(request.method === "POST" ? { body } : {}),
      // Only the named provider answers: a redirect could send the signed request elsewhere.
      redirect: "error",
      signal,
    });
    status = response.status;
    const bytes = Buffer.from(await readBodyCapped(response, RESPONSE_MAX_BYTES, signal));
    if (
      status === 413 &&
      request.payload?.kind === "catalog" &&
      sameHex(
        response.headers.get("x-ecp-sig") ?? "",
        signProviderResponse(pairing.key, nonce, status, bytes),
      )
    )
      throw new CredentialProviderError("too_large");
    if (status !== 200) {
      throw new CredentialProviderError(status === 403 ? "refused" : "unavailable");
    }
    const sig = response.headers.get("x-ecp-sig") ?? "";
    if (!sameHex(sig, signProviderResponse(pairing.key, nonce, 200, bytes)))
      throw new CredentialProviderError("invalid");
    const answer = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (
      answer.v !== 1 ||
      answer.connectionId !== pairing.connectionId ||
      answer.userId !== pairing.userId ||
      answer.nonce !== nonce ||
      answer.status !== "ok"
    )
      throw new CredentialProviderError("invalid");
    if (!request.payload) return undefined;
    if (typeof answer.payload !== "string") throw new CredentialProviderError("invalid");
    return openProviderPayload(
      pairing.key,
      { ...request.payload, connectionId: pairing.connectionId, nonce },
      answer.payload,
    );
  } catch (error) {
    options.signal?.throwIfAborted();
    // A 200 whose signature, echo or payload fails its checks is no answer.
    if (status === 200) outcome = "invalid";
    if (error instanceof CredentialProviderError) throw error;
    throw new CredentialProviderError(status === undefined ? "unavailable" : "invalid");
  } finally {
    getLogger().info("credential_provider.request", {
      connectionId: pairing.connectionId,
      path: request.path,
      outcome: outcome ?? statusClass(status),
      ms: Math.round(performance.now() - started),
    });
  }
}
