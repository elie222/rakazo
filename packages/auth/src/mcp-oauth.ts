import { createHash, randomUUID } from "node:crypto";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { mcp } from "@better-auth/mcp";
import { createResourceServerChallenge } from "@better-auth/oauth-provider";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import {
  createDpopReplayStore,
  requestToResourceInput,
  verifyAccessTokenRequest,
} from "better-auth/oauth2";
import { jwt } from "better-auth/plugins";
import { API_KEY_RATE_LIMIT } from "./api-keys.js";
import type { Auth } from "./index.js";
import type { McpOAuthConfig } from "./mcp-oauth-config.js";
import { MCP_SCOPE } from "./mcp-oauth-config.js";

const SCOPES = [MCP_SCOPE, "offline_access"];
const CONSENT_CLAIM = "rakazo_mcp_consent";
const MCP_OAUTH_ENDPOINTS = new Set([
  "/oauth2/authorize",
  "/oauth2/consent",
  "/oauth2/introspect",
  "/oauth2/register",
  "/oauth2/revoke",
  "/oauth2/token",
]);

function mcpProtocolOnly(resource: string): BetterAuthPlugin {
  return {
    id: "mcp-protocol-only",
    hooks: {
      before: [
        {
          matcher: ({ path }) =>
            Boolean(path?.startsWith("/oauth2/") || path?.startsWith("/admin/oauth2/")),
          handler: createAuthMiddleware(async (ctx) => {
            if (!MCP_OAUTH_ENDPOINTS.has(ctx.path)) throw new APIError("NOT_FOUND");
            // Anonymous registration is for MCP. It cannot configure server-side fetches
            // outside the client metadata resolver or add OpenID Connect logout callbacks.
            if (
              ctx.path === "/oauth2/register" &&
              (ctx.body?.backchannel_logout_uri !== undefined || ctx.body?.jwks_uri !== undefined)
            ) {
              throw new APIError("BAD_REQUEST", { error: "invalid_client_metadata" });
            }
            if (ctx.path === "/oauth2/authorize") {
              // The issuer serves one resource. Bind a missing indicator before consent, so
              // the authorization code and refresh token inherit the same audience.
              const source = ctx.method === "POST" ? "body" : "query";
              const parameters = ctx[source];
              if (parameters?.resource === undefined) {
                return { context: { [source]: { ...parameters, resource } } };
              }
            }
          }),
        },
      ],
    },
  };
}

export function mcpOAuthPlugins(
  { resource, issuer, consentPage }: McpOAuthConfig,
  prisma: PrismaClient,
) {
  return [
    mcpProtocolOnly(resource),
    jwt({ jwt: { issuer }, disableSettingJwtHeader: true }),
    mcp({
      resource,
      resources: [{ identifier: resource, name: "Rakazo MCP", allowedScopes: SCOPES }],
      loginPage: consentPage,
      consentPage,
      scopes: SCOPES,
      grantTypes: ["authorization_code", "refresh_token"],
      extensions: [
        {
          claims: {
            accessToken: async ({ user, client, resources }) => {
              if (!user || !resources?.includes(resource)) return {};
              const consent = await prisma.oauthConsent.findFirst({
                where: {
                  userId: user.id,
                  clientId: client.clientId,
                  resources: { has: resource },
                  scopes: { has: MCP_SCOPE },
                },
                orderBy: { createdAt: "desc" },
                select: { id: true },
              });
              if (!consent) throw new APIError("BAD_REQUEST", { error: "invalid_grant" });
              return { [CONSENT_CLAIM]: consent.id };
            },
          },
        },
      ],
      accessTokenExpiresIn: 300,
      refreshTokenReuseInterval: 0,
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      rateLimit: { register: { window: 15 * 60, max: 15 } },
      clientRegistrationDefaultApplicationType: "infer",
      storeTokens: "hashed",
    }),
    cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
    {
      id: "mcp-client-retention",
      hooks: {
        after: [
          {
            matcher: ({ path }) => path === "/oauth2/register",
            handler: createAuthMiddleware(async ({ context }) => {
              if (isAPIError(context.returned)) return;
              await bestEffort(
                "prune abandoned MCP client registrations",
                prisma.oauthClient.deleteMany({
                  where: {
                    createdAt: { lt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) },
                    userId: null,
                    clientDiscoveryId: null,
                    oauthConsents: { none: {} },
                  },
                  limit: 100,
                }),
              );
            }),
          },
        ],
      },
    } satisfies BetterAuthPlugin,
  ] as const;
}

export type McpOAuthGrant = {
  userId: string;
  email: string;
  clientId: string;
  stillActive(): Promise<boolean>;
};

async function mcpRequestRetryAfter(
  prisma: PrismaClient,
  { userId, clientId }: Pick<McpOAuthGrant, "userId" | "clientId">,
  maxRequests: number = API_KEY_RATE_LIMIT.maxRequests,
) {
  const { timeWindow } = API_KEY_RATE_LIMIT;
  const now = Date.now();
  const windowStart = BigInt(Math.floor(now / timeWindow) * timeWindow);
  const key = `mcp:${createHash("sha256")
    .update(JSON.stringify([userId, clientId]))
    .digest("hex")}`;
  // A single row per account and client survives token refresh and is shared by all API instances.
  // Use a fresh primary key per attempt so concurrent first-window inserts conflict only on `key`.
  const allowed = await prisma.$executeRaw`
    INSERT INTO "rateLimit" (id, key, count, "lastRequest")
    VALUES (${randomUUID()}, ${key}, 1, ${windowStart})
    ON CONFLICT (key) DO UPDATE
      SET count = CASE WHEN "rateLimit"."lastRequest" < EXCLUDED."lastRequest"
        THEN 1 ELSE "rateLimit".count + 1 END,
        "lastRequest" = GREATEST("rateLimit"."lastRequest", EXCLUDED."lastRequest")
      WHERE "rateLimit"."lastRequest" < EXCLUDED."lastRequest" OR "rateLimit".count < ${maxRequests}
  `;
  return allowed ? 0 : Math.ceil((Number(windowStart) + timeWindow - now) / 1000);
}

/** OAuth grants are only presented to the MCP route. API keys use their existing verifier. */
export function mcpOAuthAccess(
  auth: Auth,
  prisma: PrismaClient,
  { resource, issuer }: McpOAuthConfig,
  maxRequests: number = API_KEY_RATE_LIMIT.maxRequests,
) {
  const jwksCacheKey = {};
  const denied = () => new APIError("UNAUTHORIZED", { message: "MCP sign-in required" });
  const verify = async (request: Request): Promise<McpOAuthGrant> => {
    const claims = await verifyAccessTokenRequest(
      { ...requestToResourceInput(request), url: resource },
      {
        jwksFetch: () => auth.api.getJwks(),
        jwksCacheKey,
        verifyOptions: {
          audience: resource,
          issuer,
          typ: "at+jwt",
          requiredClaims: ["exp", "sub", "azp", CONSENT_CLAIM],
        },
        requiredScopes: [MCP_SCOPE],
        dpop: { replayStore: createDpopReplayStore((await auth.$context).internalAdapter) },
      },
    );
    const { sub: userId, azp: clientId, sid: sessionId, exp } = claims;
    const consentId = claims[CONSENT_CLAIM];
    if (
      !userId ||
      typeof clientId !== "string" ||
      (sessionId !== undefined && typeof sessionId !== "string") ||
      !exp ||
      typeof consentId !== "string"
    ) {
      throw denied();
    }
    // An offline grant outlives its browser session: once that expires, a live refresh token is
    // what keeps the client signed in. Revoking deletes both.
    const stillSignedIn = async () => {
      if (sessionId) {
        const session = await prisma.session.findFirst({
          where: { id: sessionId, userId },
          select: { expiresAt: true },
        });
        if (!session) return false;
        if (session.expiresAt > new Date()) return true;
      }
      const grant = await prisma.oauthRefreshToken.findFirst({
        where: {
          userId,
          clientId,
          resources: { has: resource },
          revoked: null,
          expiresAt: { gt: new Date() },
        },
        select: { id: true },
      });
      return Boolean(grant);
    };
    // Expiry is checked as the request starts. An open tool call keeps checking the grant and
    // sign-in so a normal token refresh cannot turn a completed send into a request to retry it.
    const readActiveUser = () =>
      runAsSystem("verify MCP authorization", async () => {
        if (!(await stillSignedIn())) return null;
        return prisma.user.findFirst({
          where: {
            id: userId,
            deactivatedAt: null,
            oauthConsents: {
              some: {
                id: consentId,
                clientId,
                resources: { has: resource },
                scopes: { has: MCP_SCOPE },
                client: { OR: [{ disabled: false }, { disabled: null }] },
              },
            },
          },
          select: { email: true },
        });
      });
    const user = await readActiveUser();
    if (!user) throw denied();
    return {
      userId,
      email: user.email,
      clientId,
      stillActive: async () => Boolean(await readActiveUser()),
    };
  };

  return {
    authenticate: (request: Request) =>
      runAsSystem("authenticate MCP request", () => verify(request)),
    requestRetryAfter: (grant: McpOAuthGrant) => mcpRequestRetryAfter(prisma, grant, maxRequests),
    challenge: (request: Request, error: unknown) =>
      createResourceServerChallenge(error, resource, { challengeScopes: [MCP_SCOPE], request }),
  };
}

export type McpOAuthAccess = ReturnType<typeof mcpOAuthAccess>;

export async function answerMcpConsent(
  auth: Auth,
  cookie: string,
  input: { accept: boolean; query: string },
) {
  try {
    return await runAsSystem("answer MCP OAuth consent", () =>
      auth.api.oauth2Consent({
        body: { accept: input.accept, oauth_query: input.query },
        headers: new Headers({ cookie, accept: "application/json" }),
      }),
    );
  } catch (error) {
    if (isAPIError(error) && error.statusCode >= 400 && error.statusCode < 500)
      throw new ClientError("BAD_REQUEST", "Could not continue MCP authorization");
    throw error;
  }
}
