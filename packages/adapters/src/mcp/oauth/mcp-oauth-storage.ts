import type { Prisma } from "@rakazo/db";
import { personalOrOrganizationItemIn, serverSecretIn, serverSecretOwner } from "@rakazo/db";
import { advisoryLock } from "../../locks/advisory-lock.js";
import { McpCredentialRefusedError } from "./mcp-oauth-provider.js";

type ActorRef = { spaceId: string; userId: string };
type MaterialSnapshot = {
  server: { endpoint: string | null; secretId: string | null };
  secret: { id: string; ciphertext: string } | null;
};

/** Serializes changes to one MCP server's stored credential across the API and worker. */
export function lockMcpOAuthMaterial(
  tx: Prisma.TransactionClient,
  serverId: string,
): Promise<unknown> {
  return advisoryLock(tx, "mcp-oauth-material", serverId);
}

export async function snapshotMaterial(
  tx: Prisma.TransactionClient,
  serverId: string,
  context: ActorRef,
  expectedEndpoint?: string | null,
): Promise<MaterialSnapshot> {
  const server = await tx.mcpServer.findFirst({
    where: { id: serverId, ...personalOrOrganizationItemIn(context) },
    select: { endpoint: true, secretId: true },
  });
  if (!server) throw new McpCredentialRefusedError("MCP server is unavailable");
  if (expectedEndpoint !== undefined && server.endpoint !== expectedEndpoint)
    throw new McpCredentialRefusedError(
      "MCP server endpoint changed during authorization; reconnect this server",
    );
  const secret = server.secretId
    ? await tx.secret.findFirst({
        where: { id: server.secretId, ...serverSecretIn(context) },
      })
    : null;
  return { server, secret };
}

/** Swap in `stored` if the snapshot is still current. The caller holds the credential lock. */
export async function commitMaterial(
  tx: Prisma.TransactionClient,
  serverId: string,
  context: ActorRef,
  snapshot: MaterialSnapshot,
  stored: { id: string; ciphertext: string } | undefined,
  incrementRevision = false,
): Promise<false | { revision: number }> {
  const server = await tx.mcpServer.findFirst({
    where: { id: serverId, ...personalOrOrganizationItemIn(context) },
    select: {
      endpoint: true,
      secretId: true,
      spaceId: true,
      allSpaces: true,
      organizationId: true,
    },
  });
  if (!server) throw new McpCredentialRefusedError("MCP server is unavailable");
  if (server.endpoint !== snapshot.server.endpoint || server.secretId !== snapshot.server.secretId)
    return false;
  if (server.secretId)
    await tx.$queryRaw`SELECT id FROM secrets WHERE id = ${server.secretId} FOR UPDATE`;
  const current = server.secretId
    ? await tx.secret.findFirst({
        where: { id: server.secretId, ...serverSecretIn(context) },
      })
    : null;
  if (current?.ciphertext !== snapshot.secret?.ciphertext) return false;
  if (stored)
    await tx.secret.create({
      data: {
        id: stored.id,
        ...(await serverSecretOwner(tx, { id: serverId, ...server }, context)),
        kind: "mcp",
        ciphertext: stored.ciphertext,
      },
    });
  const { revision } = await tx.mcpServer.update({
    where: { id: serverId },
    data: {
      secretId: stored?.id ?? null,
      ...(incrementRevision ? { revision: { increment: 1 } } : {}),
    },
  });
  if (server.secretId && server.secretId !== stored?.id)
    await tx.secret.deleteMany({ where: { id: server.secretId } });
  return { revision };
}
