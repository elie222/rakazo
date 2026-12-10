import { createHash } from "node:crypto";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { availableInSpace, itemSecretIn } from "@rakazo/db";
import { connectorHeaders, McpConfigSchema } from "../../integrations/installed-connectors.js";
import { stableStringify } from "../../routines/routine-watch-reading.js";
import { McpEventRequestError } from "./event-protocol.js";

/**
 * An event source is an MCP server row or a remote MCP app (a capability install of kind "mcp").
 * A watch names a server by its id and an app by this prefix and the install's id, which no
 * server id has, so watches saved before apps could be watched keep meaning the same server.
 */
const INSTALL_SOURCE_PREFIX = "install:";

type Scope = { spaceId: string; userId: string };
export type McpInstallSource = {
  id: string;
  name: string;
  source: string;
  secretId: string | null;
  config: unknown;
};

export function installSourceId(installId: string) {
  return `${INSTALL_SOURCE_PREFIX}${installId}`;
}

/** The install a watch's source id names, or null for an MCP server row. */
export function installIdOf(sourceId: string): string | null {
  return sourceId.startsWith(INSTALL_SOURCE_PREFIX)
    ? sourceId.slice(INSTALL_SOURCE_PREFIX.length) || null
    : null;
}

/** The apps a bot of this owner reaches in this Space, as its tools do. */
export function availableInstalls(scope: Scope): Prisma.CapabilityInstallWhereInput {
  return { ...availableInSpace(scope), kind: "mcp" };
}

/**
 * Stands in for a server's revision: it changes when the app's address, credential or settings
 * do, so a subscription or a claimed run made with the old connection is not kept.
 */
export function installRevision(install: Pick<McpInstallSource, "source" | "secretId" | "config">) {
  const digest = createHash("sha256")
    .update(stableStringify([install.source, install.secretId, install.config]))
    .digest();
  return digest.readUInt32BE(0) & 0x7fffffff;
}

/** The app's request headers, built as its tool calls build them, and the credential they carry. */
export async function installConnection(
  deps: { prisma: Pick<PrismaClient, "secret">; secrets: Pick<SecretStore, "load"> },
  install: McpInstallSource,
  scope: Scope,
  signal: AbortSignal,
): Promise<{ headers: Record<string, string>; credential?: string }> {
  const config = McpConfigSchema.safeParse(install.config);
  if (!config.success) throw new McpEventRequestError("Check this app's connection settings.");
  let credential: string | undefined;
  if (install.secretId) {
    const row = await deps.prisma.secret.findFirst({
      where: { id: install.secretId, ...itemSecretIn(scope) },
    });
    if (row) credential = await deps.secrets.load(row.ciphertext, { recordId: row.id, signal });
  }
  return { headers: connectorHeaders(config.data, credential), credential };
}

/**
 * Whether the app still reaches this owner's bot with the connection the check used. The row is
 * held until the run's transaction ends, so removing the app waits for it.
 */
export async function installStillAuthorized(
  tx: Pick<Prisma.TransactionClient, "capabilityInstall" | "$queryRaw">,
  scope: Scope,
  installId: string,
  revision: number,
) {
  const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "capability_installs" WHERE id = ${installId} FOR SHARE
  `;
  if (!locked) return false;
  const install = await tx.capabilityInstall.findFirst({
    where: { ...availableInstalls(scope), id: installId },
    select: { source: true, secretId: true, config: true },
  });
  return Boolean(install && installRevision(install) === revision);
}
