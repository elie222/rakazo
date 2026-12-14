import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ClientError, cancelResponseBody, readBoundedJsonResponse } from "@autobots/core";
import * as z from "zod";
import type {
  ComputerSignInDefinition,
  SandboxProviderOptions,
} from "../computer-provider-descriptor.js";
import { computerProviderRegistry } from "../computer-provider-registry.js";

const STATE_TTL_MS = 10 * 60_000;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;

/** What an account's sign-in to a computer provider holds: OAuth tokens, kept sealed. */
export interface ComputerGrant {
  accessToken: string;
  refreshToken?: string;
  /** Unix milliseconds; absent when the provider gave no lifetime. */
  expiresAt?: number;
}

/** The deployment's registered app with one provider. */
export interface ComputerSignInClient {
  provider: string;
  definition: ComputerSignInDefinition;
  clientId: string;
  clientSecret?: string;
}

/** The provider ended the sign-in (revoked, or a refresh token reused), so only a new one helps. */
export class ComputerSignInEndedError extends ClientError {
  constructor(displayName: string) {
    super(
      "BAD_REQUEST",
      `Sign in to ${displayName} again in Settings to use this computer.`,
      "COMPUTER_SIGN_IN_ENDED",
    );
    this.name = "ComputerSignInEndedError";
  }
}

/** The app the deployment registered with `provider`, when it supports sign-in and set one up. */
export function computerSignInClient(
  provider: string,
  options: SandboxProviderOptions,
): ComputerSignInClient | undefined {
  const definition = computerProviderRegistry.find((entry) => entry.id === provider)?.signIn;
  if (!definition) return undefined;
  const clientId = options[definition.clientId] as string | undefined;
  const clientSecret = definition.clientSecret
    ? (options[definition.clientSecret] as string | undefined)
    : undefined;
  // A provider that issues its app a secret refuses token requests without it.
  if (!clientId || (definition.clientSecret && !clientSecret)) return undefined;
  return { provider, definition, clientId, ...(clientSecret ? { clientSecret } : {}) };
}

export function grantUsable(grant: ComputerGrant, now = Date.now()): boolean {
  return Boolean(grant.refreshToken) || grant.expiresAt === undefined || grant.expiresAt > now;
}

function sign(key: string, purpose: string, value: string): string {
  return createHmac("sha256", key)
    .update(`computer-sign-in:${purpose}:${value}`)
    .digest("base64url");
}

const StatePayload = z.object({ p: z.string(), u: z.string(), e: z.number(), n: z.string() });

/**
 * Where to send the browser. The state is signed and names the user, so only the person who
 * started a sign-in can finish it; the PKCE verifier is derived from it, so nothing is stored.
 */
export function computerSignInUrl(
  client: ComputerSignInClient,
  input: { userId: string; redirectUri: string; key: string; now?: number },
): string {
  const payload = Buffer.from(
    JSON.stringify({
      p: client.provider,
      u: input.userId,
      e: (input.now ?? Date.now()) + STATE_TTL_MS,
      n: randomBytes(16).toString("base64url"),
    }),
  ).toString("base64url");
  const state = `${payload}.${sign(input.key, "state", payload)}`;
  const challenge = createHash("sha256")
    .update(sign(input.key, "verifier", state))
    .digest("base64url");
  const url = new URL(client.definition.authorizeUrl);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: input.redirectUri,
    scope: client.definition.scopes.join(" "),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  return url.href;
}

/** The provider and PKCE verifier of a sign-in this user started and has not let expire. */
export function readComputerSignInState(
  state: string,
  input: { userId: string; key: string; now?: number },
): { provider: string; verifier: string } {
  const expired = new ClientError("BAD_REQUEST", "This sign-in expired. Start it again.");
  const [payload, signature, extra] = state.split(".");
  if (!payload || !signature || extra !== undefined) throw expired;
  const expected = Buffer.from(sign(input.key, "state", payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw expired;
  let parsed: z.infer<typeof StatePayload>;
  try {
    parsed = StatePayload.parse(JSON.parse(Buffer.from(payload, "base64url").toString()));
  } catch {
    throw expired;
  }
  if (parsed.u !== input.userId || parsed.e <= (input.now ?? Date.now())) throw expired;
  return { provider: parsed.p, verifier: sign(input.key, "verifier", state) };
}

const TokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
});

async function requestToken(
  client: ComputerSignInClient,
  params: Record<string, string>,
  signal: AbortSignal,
): Promise<ComputerGrant | "invalid_grant"> {
  const response = await fetch(client.definition.tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      ...params,
      client_id: client.clientId,
      ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
    }),
    redirect: "error",
    signal,
  });
  if (response.status === 400 || response.status === 401) {
    // OAuth answers a refused token request with a JSON error.
    const body = z
      .object({ error: z.string() })
      .safeParse(
        await readBoundedJsonResponse<unknown>(response, MAX_TOKEN_RESPONSE_BYTES, signal),
      ).data;
    if (body?.error === "invalid_grant") return "invalid_grant";
    throw new Error(
      `Computer sign-in token request was refused: ${body?.error ?? response.status}`,
    );
  }
  if (!response.ok) {
    cancelResponseBody(response);
    throw new Error(`Computer sign-in token request returned HTTP ${response.status}`);
  }
  const tokens = TokenResponse.parse(
    await readBoundedJsonResponse<unknown>(response, MAX_TOKEN_RESPONSE_BYTES, signal),
  );
  return {
    accessToken: tokens.access_token,
    ...(tokens.refresh_token ? { refreshToken: tokens.refresh_token } : {}),
    ...(tokens.expires_in ? { expiresAt: Date.now() + tokens.expires_in * 1000 } : {}),
  };
}

export async function exchangeComputerSignInCode(
  client: ComputerSignInClient,
  input: { code: string; verifier: string; redirectUri: string; signal: AbortSignal },
): Promise<ComputerGrant> {
  const grant = await requestToken(
    client,
    {
      grant_type: "authorization_code",
      code: input.code,
      code_verifier: input.verifier,
      redirect_uri: input.redirectUri,
    },
    input.signal,
  );
  if (grant === "invalid_grant")
    throw new ClientError("BAD_REQUEST", "This sign-in expired. Start it again.");
  return grant;
}

/** A new grant, or `"invalid_grant"` when the provider ended this one. */
export async function refreshComputerGrant(
  client: ComputerSignInClient,
  refreshToken: string,
  signal: AbortSignal,
): Promise<ComputerGrant | "invalid_grant"> {
  const grant = await requestToken(
    client,
    { grant_type: "refresh_token", refresh_token: refreshToken },
    signal,
  );
  // A provider that does not rotate refresh tokens keeps the one it was sent.
  return grant === "invalid_grant" ? grant : { refreshToken, ...grant };
}

/** Ends the grant at the provider, so disconnecting in Settings removes Autobots's access there too. */
export async function revokeComputerGrant(
  client: ComputerSignInClient,
  grant: ComputerGrant,
  signal: AbortSignal,
): Promise<void> {
  const url = client.definition.revokeUrl;
  if (!url) return;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      token: grant.refreshToken ?? grant.accessToken,
      client_id: client.clientId,
      ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
    }),
    redirect: "error",
    signal,
  });
  cancelResponseBody(response);
  if (!response.ok) throw new Error(`Computer sign-in revoke returned HTTP ${response.status}`);
}
