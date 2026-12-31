import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type { McpServerHealth } from "@rakazo/contracts";
import { MCP_OAUTH_CLIENT_REQUIRED, MCP_OAUTH_METHOD_UNSUPPORTED } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

const HEALTH_MESSAGE_MAX = 2000;

export const MCP_TOOL_AUTH_FAILURE = "The server rejected the connection credentials.";

/** What the MCP SDK throws when an authorization server offers no dynamic client
 * registration; only a client registered with it out of band can sign in. */
export const MCP_DYNAMIC_REGISTRATION_UNSUPPORTED =
  "Incompatible auth server: does not support dynamic client registration";

/** Why OAuth sign-in needs help. Methods Rakazo cannot perform are named instead of asking for
 * a client, since one entered by hand could use none of them either. */
export function mcpOAuthRequirementMessage(unsupportedAuthMethods?: readonly string[]): string {
  return unsupportedAuthMethods?.length
    ? `${MCP_OAUTH_METHOD_UNSUPPORTED} (${unsupportedAuthMethods.join(", ")}).`
    : MCP_DYNAMIC_REGISTRATION_UNSUPPORTED;
}

/** Whether connecting failed because the server needs a pre-registered OAuth client. */
export function needsMcpOAuthClient(error: unknown, depth = 0): boolean {
  if (depth > 5 || !(error instanceof Error)) return false;
  if (error.message.includes(MCP_DYNAMIC_REGISTRATION_UNSUPPORTED)) return true;
  return needsMcpOAuthClient(error.cause, depth + 1);
}

export type FailedOAuthRequest = {
  href: string;
  method: string;
  status: number;
  registrationUnavailable?: boolean;
};

/** Whether the authorization server turned away our client registration as not allowed
 * (401, 403 or an explicit registration refusal): it accepts only clients registered with it
 * out of band, so the user must enter one. */
export function refusedRegistration(
  failed: FailedOAuthRequest | undefined,
  discovery: OAuthDiscoveryState | undefined,
): boolean {
  if (
    failed?.method !== "POST" ||
    (failed.status !== 401 &&
      failed.status !== 403 &&
      !(failed.status === 400 && failed.registrationUnavailable))
  )
    return false;
  const endpoint = discovery?.authorizationServerMetadata?.registration_endpoint;
  return endpoint !== undefined && new URL(endpoint).href === failed.href;
}

/** A health observation to persist on an MCP server row. */
export type McpServerHealthUpdate = {
  status: McpServerHealth["status"];
  message?: string | null;
  toolCount?: number | null;
  observedAt?: Date;
  toolSucceeded?: boolean;
};

/**
 * Write the last launch/discovery outcome of an MCP server. Propagates database errors so callers
 * inside an interactive transaction roll back cleanly rather than aborting a subsequent statement.
 */
export async function writeMcpServerHealth(
  prisma: Pick<PrismaClient, "mcpServer">,
  where: Prisma.McpServerWhereInput & { id: string },
  update: McpServerHealthUpdate,
  observedAt = update.observedAt,
): Promise<boolean> {
  // updateMany so a server deleted mid-probe is a silent no-op. Only health columns are
  // written: `revision` stays put (a bump evicts live sessions). `updatedAt` is touched by
  // Prisma's @updatedAt, but nothing orders or version-checks on it (it is display-only).
  const conditions: Prisma.McpServerWhereInput[] = [where];
  if (observedAt)
    conditions.push({ OR: [{ healthCheckedAt: null }, { healthCheckedAt: { lte: observedAt } }] });
  // A listing that started before a tool rejected credentials can finish later.
  // Check the current row atomically, including when another worker wrote it.
  if (update.status === "ok" && !update.toolSucceeded)
    conditions.push({
      OR: [{ healthMessage: null }, { healthMessage: { not: MCP_TOOL_AUTH_FAILURE } }],
    });
  const result = await prisma.mcpServer.updateMany({
    where: conditions.length === 1 ? where : { AND: conditions },
    data: {
      healthStatus: update.status,
      healthMessage:
        update.status === "ok" || !update.message
          ? null
          : update.message.slice(0, HEALTH_MESSAGE_MAX),
      healthToolCount: update.toolCount ?? null,
      healthCheckedAt: observedAt ?? new Date(),
    },
  });
  return result.count > 0;
}

/**
 * Persist the last launch/discovery outcome of an MCP server so the settings UI can show it.
 * Never throws: a health write must not turn a working tool call into a failure.
 */
export async function recordMcpServerHealth(
  prisma: Pick<PrismaClient, "mcpServer">,
  serverId: string,
  update: McpServerHealthUpdate,
  /** Only record it while the server still has this revision, so a result about old
   * settings never replaces one about the current settings. */
  revision?: number,
): Promise<boolean> {
  try {
    const where = { id: serverId, ...(revision === undefined ? {} : { revision }) };
    return await writeMcpServerHealth(prisma, where, update);
  } catch (error) {
    getLogger().error("mcp server health write failed", error, { "mcp.server.id": serverId });
    return false;
  }
}

export function mcpServerHealthDto(
  row: {
    healthStatus: string;
    healthMessage: string | null;
    healthToolCount: number | null;
    healthCheckedAt: Date | null;
  },
  /** An operator default client can sign in, so a recorded reason why none can is out of date. */
  defaultClient = false,
): McpServerHealth {
  const status = (["unknown", "installing", "ok", "error"] as const).find(
    (value) => value === row.healthStatus,
  );
  const needsClient =
    status === "error" && row.healthMessage?.includes(MCP_DYNAMIC_REGISTRATION_UNSUPPORTED);
  const unsupported =
    status === "error" && row.healthMessage?.startsWith(MCP_OAUTH_METHOD_UNSUPPORTED);
  if ((needsClient || unsupported) && defaultClient)
    return { status: "unknown", message: null, code: null, toolCount: null, checkedAt: null };
  return {
    status: status ?? "unknown",
    message: row.healthMessage ?? null,
    code: needsClient ? MCP_OAUTH_CLIENT_REQUIRED : null,
    toolCount: row.healthToolCount ?? null,
    checkedAt: row.healthCheckedAt?.toISOString() ?? null,
  };
}
