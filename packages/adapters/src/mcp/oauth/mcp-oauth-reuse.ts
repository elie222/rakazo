import {
  canReuseMcpOAuthClient,
  GOOGLE_MCP_ENDPOINTS,
  sharedGoogleClientSource,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { mcpServerIn } from "@rakazo/db";
import type { McpOAuthDefaultClients } from "./mcp-oauth-default-clients.js";
import { defaultListsServer } from "./mcp-oauth-default-clients.js";
import type { OAuthMaterial, PreRegisteredClient } from "./mcp-oauth-material.js";

type ServerRef = { id: string; endpoint: string | null; secretId: string | null };
export type PersonalServer = ServerRef & {
  userId?: string | null;
  organizationId?: string | null;
  accountOfId?: string | null;
};

export async function reusableClient(
  prisma: PrismaClient,
  server: PersonalServer,
  context: { userId: string; spaceId: string },
  material: OAuthMaterial,
  defaults: McpOAuthDefaultClients,
  readClient: (server: ServerRef) => Promise<PreRegisteredClient | undefined>,
) {
  if (
    server.userId !== context.userId ||
    server.organizationId ||
    !server.endpoint ||
    material.oauthClient ||
    material.oauth?.tokens ||
    material.oauth?.clientInformation ||
    material.secret ||
    material.queryAuth ||
    Object.keys(material.headers ?? {}).length
  )
    return;
  const where = {
    ...mcpServerIn(context),
    userId: context.userId,
    organizationId: null,
    enabled: true,
    accountOfId: null,
  };
  if (server.accountOfId) {
    const parentWhere = { ...where, id: server.accountOfId, endpoint: server.endpoint };
    const parent = await prisma.mcpServer.findFirst({ where: parentWhere });
    if (!parent?.secretId) return;
    const oauthClient = await readClient(parent);
    if (
      !oauthClient ||
      !canReuseMcpOAuthClient(
        {
          ...parent,
          oauthClientId: oauthClient.client_id,
          oauthAuthorizationServer: oauthClient.authorization_server,
        },
        server.endpoint,
      )
    )
      return;
    // An account hint belongs to the original user, not the shared registration.
    if (oauthClient.authorization_params) {
      const params = new URLSearchParams(oauthClient.authorization_params);
      if (params.has("login_hint")) {
        params.delete("login_hint");
        oauthClient.authorization_params = params.toString() || undefined;
      }
    }

    return { parent, parentWhere, oauthClient };
  }
  if (
    !GOOGLE_MCP_ENDPOINTS.includes(server.endpoint) ||
    defaultListsServer(defaults, server.endpoint)
  )
    return;
  const rows = await prisma.mcpServer.findMany({
    where: {
      ...where,
      secretId: { not: null },
      endpoint: { in: GOOGLE_MCP_ENDPOINTS, not: server.endpoint },
    },
    select: { id: true, endpoint: true, secretId: true },
    orderBy: { updatedAt: "desc" },
  });
  const candidates = await Promise.all(
    rows.map(async (parent) => {
      const oauthClient = await readClient(parent);
      return {
        parent,
        endpoint: parent.endpoint,
        oauthClientId: oauthClient?.client_id,
        oauthAuthorizationServer: oauthClient?.authorization_server,
        oauthClient,
      };
    }),
  );
  const source = sharedGoogleClientSource(server.endpoint, candidates);
  if (!source?.oauthClient) return;
  // Scopes, extra parameters and grants belong to the source service.
  const { client_id, client_secret, authorization_server } = source.oauthClient;
  return {
    parent: source.parent,
    parentWhere: { ...where, id: source.parent.id, endpoint: source.endpoint },
    oauthClient: { client_id, client_secret, authorization_server },
  };
}
