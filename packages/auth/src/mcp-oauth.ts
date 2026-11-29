import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { mcp } from "@better-auth/mcp";
import { createResourceServerChallenge } from "@better-auth/oauth-provider";
import { BOT_MCP_CONSENT_PATH, BOT_MCP_PATH } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import {
  createDpopReplayStore,
  requestToResourceInput,
  verifyAccessTokenRequest,
} from "better-auth/oauth2";
import { jwt } from "better-auth/plugins";
import type { Auth } from "./index.js";

const MCP_SCOPE = "mcp:use";
const SCOPES = [MCP_SCOPE, "offline_access"];
const MCP_OAUTH_ENDPOINTS = new Set([
  "/oauth2/authorize",
  "/oauth2/consent",
  "/oauth2/introspect",
  "/oauth2/register",
  "/oauth2/revoke",
  "/oauth2/token",
]);

const mcpProtocolOnly: BetterAuthPlugin = {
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
        }),
      },
    ],
  },
};

function secureOrigin(url: URL) {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  );
}

export function mcpOAuthConfig(webOrigin: string, authOrigin: string) {
  const resource = new URL(BOT_MCP_PATH, webOrigin);
  const issuer = new URL(authOrigin);
  if (!secureOrigin(resource) || !secureOrigin(issuer)) return undefined;
  return {
    resource: resource.href,
    issuer: issuer.origin,
    consentPage: new URL(BOT_MCP_CONSENT_PATH, webOrigin).href,
  };
}

type McpOAuthConfig = NonNullable<ReturnType<typeof mcpOAuthConfig>>;

export function mcpOAuthPlugins({ resource, issuer, consentPage }: McpOAuthConfig) {
  return [
    mcpProtocolOnly,
    jwt({ jwt: { issuer }, disableSettingJwtHeader: true }),
    mcp({
      resource,
      resources: [{ identifier: resource, name: "Rakazo MCP", allowedScopes: SCOPES }],
      loginPage: consentPage,
      consentPage,
      scopes: SCOPES,
      grantTypes: ["authorization_code", "refresh_token"],
      accessTokenExpiresIn: 300,
      refreshTokenReuseInterval: 0,
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationDefaultApplicationType: "infer",
      storeTokens: "hashed",
    }),
    cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
  ] as const;
}

export type McpOAuthGrant = {
  userId: string;
  email: string;
  clientId: string;
  stillActive(): Promise<boolean>;
};

/** OAuth grants are only presented to the MCP route. API keys use their existing verifier. */
export function mcpOAuthAccess(
  auth: Auth,
  prisma: PrismaClient,
  { resource, issuer }: McpOAuthConfig,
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
          requiredClaims: ["exp", "sub", "azp", "sid"],
        },
        requiredScopes: [MCP_SCOPE],
        dpop: { replayStore: createDpopReplayStore((await auth.$context).internalAdapter) },
      },
    );
    const { sub: userId, azp: clientId, sid: sessionId, exp } = claims;
    if (!userId || typeof clientId !== "string" || typeof sessionId !== "string" || !exp) {
      throw denied();
    }
    const readActiveUser = () =>
      runAsSystem("verify MCP authorization", async () => {
        if (Date.now() >= exp * 1000) return null;
        const session = await prisma.session.findFirst({
          where: {
            id: sessionId,
            userId,
            expiresAt: { gt: new Date() },
            user: {
              deactivatedAt: null,
              oauthConsents: {
                some: {
                  clientId,
                  resources: { has: resource },
                  scopes: { has: MCP_SCOPE },
                  client: { OR: [{ disabled: false }, { disabled: null }] },
                },
              },
            },
          },
          select: { user: { select: { email: true } } },
        });
        return session?.user ?? null;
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
    challenge: (request: Request, error: unknown = denied()) =>
      createResourceServerChallenge(error, resource, { challengeScopes: [MCP_SCOPE], request }),
  };
}

export type McpOAuthAccess = ReturnType<typeof mcpOAuthAccess>;
