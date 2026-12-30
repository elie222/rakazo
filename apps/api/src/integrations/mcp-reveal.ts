import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import {
  assertMcpConnectionAllowed,
  IsolationError,
  managedOrganizationId,
  personalOrManagedOrganizationItemIn,
  recordSecurityEvent,
  serverSecretIn,
} from "@rakazo/db";
import type { RouterDeps } from "../router.js";
import { readMcpSecretMaterial } from "./mcp-material.js";

/** Static credential values for the edit form, refused unless the deployment switch is on. */
export async function revealMcpCredential(deps: RouterDeps, actor: Actor, id: string) {
  if (deps.env.mcpShowStoredSecrets !== true) {
    throw new ClientError("FORBIDDEN", "Revealing stored MCP credentials is disabled");
  }
  const organizationId = await managedOrganizationId(deps.prisma, actor);
  const server = await deps.prisma.mcpServer.findFirst({
    where: { id, ...personalOrManagedOrganizationItemIn(actor, organizationId) },
  });
  if (!server) throw new IsolationError();
  await assertMcpConnectionAllowed(deps.prisma, actor, server);
  const secret = server.secretId
    ? await deps.prisma.secret.findFirst({
        where: { id: server.secretId, ...serverSecretIn(actor) },
      })
    : null;
  if (!secret) return { headers: {} as Record<string, string>, secret: "" };
  const { material, loadFailure } = await readMcpSecretMaterial(deps.secrets, secret);
  if (loadFailure !== undefined) throw loadFailure;
  const headers = Object.fromEntries(
    Object.entries(material.headers ?? {}).filter(([, value]) => typeof value === "string"),
  ) as Record<string, string>;
  await recordSecurityEvent({
    type: "credential.revealed",
    userId: actor.userId,
    spaceId: actor.spaceId,
    metadata: { procedure: "mcp.servers.reveal", kind: "mcp_server", mcpServerId: server.id },
  });
  return { headers, secret: typeof material.secret === "string" ? material.secret : "" };
}
