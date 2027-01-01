import type { KeyObject } from "node:crypto";
import { createPublicKey, verify } from "node:crypto";
import { cancelResponseBody, readBoundedJsonResponse } from "@rakazo/core";
import { z } from "zod";

const CLOCK_SKEW_MS = 5 * 60 * 1000;
const CERTS_TTL_MS = 60 * 60 * 1000;
/** A push signed by a key not yet fetched refetches the keys at most this often. */
const CERTS_REFETCH_MS = 60 * 1000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;

const certsSchema = z.object({
  keys: z.array(z.object({ kid: z.string(), kty: z.literal("RSA"), n: z.string(), e: z.string() })),
});

const jwtHeaderSchema = z.object({ alg: z.literal("RS256"), kid: z.string() });

const pushClaimsSchema = z.object({
  iss: z.string(),
  aud: z.string(),
  exp: z.number(),
  iat: z.number(),
  email: z.string(),
  email_verified: z.boolean(),
});

const pubsubPushSchema = z.object({
  message: z.object({
    data: z.string().min(1),
  }),
});

interface OidcPushVerifierConfig {
  certsUrl: string;
  issuers: ReadonlySet<string>;
  audience: string;
  serviceAccountEmail: string;
  timeoutMs: number;
  label: string;
  maxResponseBytes?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

export function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function extractBearerToken(headers: Headers): string | undefined {
  return headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
}

export function decodePubSubPushJson(rawBody: string): unknown {
  const push = pubsubPushSchema.safeParse(parseJsonText(rawBody));
  if (!push.success) return undefined;
  return parseJsonText(Buffer.from(push.data.message.data, "base64").toString("utf8"));
}

function base64UrlText(part: string): string {
  return Buffer.from(part, "base64url").toString("utf8");
}

/**
 * Verifies RS256 OIDC push bearer tokens (such as Pub/Sub push notifications) against a cached
 * JWKS endpoint, checking signature, issuer, audience, verified service account email, and clock
 * skew bounds.
 */
export class OidcPushVerifier {
  private readonly http: typeof fetch;
  private readonly now: () => number;
  private readonly maxResponseBytes: number;
  private certs: { fetchedAt: number; keys: Map<string, KeyObject> } | undefined;
  private certsPromise: Promise<Map<string, KeyObject>> | undefined;

  constructor(private readonly config: OidcPushVerifierConfig) {
    this.http = config.fetch ?? fetch;
    this.now = config.now ?? Date.now;
    this.maxResponseBytes = config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  }

  async verify(jwt: string): Promise<boolean> {
    const [header, payload, signature, ...rest] = jwt.split(".");
    if (!header || !payload || !signature || rest.length) return false;
    const parsedHeader = jwtHeaderSchema.safeParse(parseJsonText(base64UrlText(header)));
    if (!parsedHeader.success) return false;
    const key = await this.signingKey(parsedHeader.data.kid);
    if (
      !key ||
      !verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        key,
        Buffer.from(signature, "base64url"),
      )
    ) {
      return false;
    }
    const claims = pushClaimsSchema.safeParse(parseJsonText(base64UrlText(payload)));
    if (!claims.success) return false;
    const now = this.now();
    return (
      this.config.issuers.has(claims.data.iss) &&
      claims.data.aud === this.config.audience &&
      claims.data.email === this.config.serviceAccountEmail &&
      claims.data.email_verified &&
      claims.data.exp * 1000 > now - CLOCK_SKEW_MS &&
      claims.data.iat * 1000 < now + CLOCK_SKEW_MS
    );
  }

  private async signingKey(kid: string): Promise<KeyObject | undefined> {
    const now = this.now();
    const cached = this.certs?.keys.get(kid);
    if (cached && this.certs && now - this.certs.fetchedAt < CERTS_TTL_MS) return cached;
    if (this.certs && now - this.certs.fetchedAt < CERTS_REFETCH_MS) return cached;
    this.certsPromise ??= (async () => {
      const response = await this.http(this.config.certsUrl, {
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      if (!response.ok) {
        cancelResponseBody(response);
        throw new Error(`${this.config.label} signing keys could not be read: ${response.status}`);
      }
      const { keys } = certsSchema.parse(
        await readBoundedJsonResponse(response, this.maxResponseBytes),
      );
      const map = new Map(
        keys.map((jwk) => [jwk.kid, createPublicKey({ key: jwk, format: "jwk" })]),
      );
      this.certs = { fetchedAt: this.now(), keys: map };
      return map;
    })().finally(() => {
      this.certsPromise = undefined;
    });
    const keys = await this.certsPromise;
    return keys.get(kid);
  }
}
