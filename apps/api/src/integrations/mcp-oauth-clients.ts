import { ORPCError } from "@orpc/server";
import type {
  McpOAuthClientSecretPayload,
  OAuthMaterial,
  SavedMcpOAuthClientSummary,
} from "@rakazo/adapters";
import { lockMcpOAuthClient, lockMcpOAuthMaterial, persistPreparedSecret } from "@rakazo/adapters";
import type {
  Actor,
  McpOAuthClientCreateInput,
  McpOAuthClientSummary,
  McpOAuthClientUpdateInput,
  McpServerConfigInput,
} from "@rakazo/contracts";
import { ClientError, retry } from "@rakazo/core";
import { IsolationError, serverSecretIn, serverSecretOwner } from "@rakazo/db";
import type { RouterDeps } from "../router.js";
import { computerContext } from "../routes/shared.js";
import { assertMcpRemoteEndpoint } from "./mcp-servers.js";

const MCP_OAUTH_CLIENT_SECRET_KIND = "mcp_oauth_client";
const PERSONAL_ONLY_MESSAGE = "Saved OAuth clients can only be used with personal MCP servers.";
const CONFLICT_RETRY = {
  attempts: 5,
  delayMs: 0,
  retryable: (error: unknown) => error instanceof ORPCError && error.code === "CONFLICT",
};
const conflictError = () => new ORPCError("CONFLICT", { message: "OAuth client changed; retry" });

/** Batch-loads saved OAuth client metadata for a list of MCP server rows. */
export async function loadSavedClientsForServers(
  prisma: RouterDeps["prisma"],
  userId: string,
  rows: ReadonlyArray<{ oauthClientRefId: string | null }>,
): Promise<Map<string, SavedMcpOAuthClientSummary>> {
  const ids = [
    ...new Set(rows.flatMap((row) => (row.oauthClientRefId ? [row.oauthClientRefId] : []))),
  ];
  if (ids.length === 0) return new Map();
  const clients = await prisma.mcpOAuthClient.findMany({
    where: { id: { in: ids }, userId },
    select: { id: true, name: true, clientId: true, authorizationServer: true },
  });
  return new Map(clients.map((client) => [client.id, client]));
}

/** Resolves and validates the next saved OAuth client reference during an MCP server update. */
export async function resolveUpdatedOAuthClientRef(
  deps: Pick<RouterDeps, "prisma">,
  actor: Actor,
  existing: { organizationId: string | null; oauthClientRefId: string | null },
  config: McpServerConfigInput | { oauthClientRefId?: string | null; oauthClient?: unknown },
): Promise<{
  nextRefId: string | null;
  refChanged: boolean;
  savedClientAuthServer: string | null;
}> {
  const nextRefId =
    "oauthClientRefId" in config && config.oauthClientRefId !== undefined
      ? config.oauthClientRefId
      : "oauthClient" in config && config.oauthClient
        ? null
        : (existing.oauthClientRefId ?? null);
  const refChanged = nextRefId !== (existing.oauthClientRefId ?? null);
  if (existing.organizationId !== null && nextRefId) {
    throw new ClientError("BAD_REQUEST", PERSONAL_ONLY_MESSAGE);
  }
  if (!nextRefId) return { nextRefId, refChanged, savedClientAuthServer: null };
  const savedClient = await deps.prisma.mcpOAuthClient.findFirst({
    where: { id: nextRefId, userId: actor.userId },
    select: { id: true, authorizationServer: true },
  });
  if (!savedClient) throw new IsolationError();
  return { nextRefId, refChanged, savedClientAuthServer: savedClient.authorizationServer };
}

type PreparedSecret = { id: string; ciphertext: string };

type LinkedServerSnapshot = {
  id: string;
  revision: number;
  secretId: string | null;
  spaceId: string | null;
  allSpaces: boolean;
  organizationId: string | null;
  secret: { id: string; ciphertext: string } | null;
  prepared: PreparedSecret | null;
  clearing: boolean;
};

function dtoOf(
  row: {
    id: string;
    name: string;
    clientId: string;
    authorizationServer: string | null;
    createdAt: Date;
    updatedAt: Date;
  },
  hasSecret: boolean,
  serverCount: number,
): McpOAuthClientSummary {
  return {
    id: row.id,
    name: row.name,
    clientId: row.clientId,
    hasSecret,
    authorizationServer: row.authorizationServer,
    serverCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function readSecretJson<T extends Record<string, unknown>>(
  deps: Pick<RouterDeps, "secrets">,
  secret: { id: string; ciphertext: string } | null,
): Promise<T> {
  if (!secret) return {} as T;
  try {
    const parsed = JSON.parse(await deps.secrets.load(secret.ciphertext, secret.id));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as T)
      : ({} as T);
  } catch {
    return {} as T;
  }
}

function buildPayload(input: {
  clientSecret?: string;
  scope?: string;
  authorizationParams?: string;
}): McpOAuthClientSecretPayload {
  return {
    ...(input.clientSecret ? { client_secret: input.clientSecret } : {}),
    ...(input.scope ? { scope: input.scope } : {}),
    ...(input.authorizationParams ? { authorization_params: input.authorizationParams } : {}),
  };
}

/** Prepares updated secret blobs for linked servers with OAuth state cleared and generation bumped. */
async function prepareLinkedServerClears(
  deps: Pick<RouterDeps, "prisma" | "secrets">,
  actor: Actor,
  clientId: string,
  operation: string,
): Promise<LinkedServerSnapshot[]> {
  const servers = await deps.prisma.mcpServer.findMany({
    where: { oauthClientRefId: clientId, userId: actor.userId },
    orderBy: { id: "asc" },
    select: {
      id: true,
      revision: true,
      secretId: true,
      spaceId: true,
      allSpaces: true,
      organizationId: true,
    },
  });
  if (servers.length === 0) return [];
  const secretIds = servers.flatMap((srv) => (srv.secretId ? [srv.secretId] : []));
  const secrets = secretIds.length
    ? await deps.prisma.secret.findMany({
        where: { id: { in: secretIds }, ...serverSecretIn(actor) },
        select: { id: true, ciphertext: true },
      })
    : [];
  const secretById = new Map(secrets.map((row) => [row.id, row]));
  return Promise.all(
    servers.map(async (srv): Promise<LinkedServerSnapshot> => {
      const secret = srv.secretId ? (secretById.get(srv.secretId) ?? null) : null;
      const material = await readSecretJson<OAuthMaterial>(deps, secret);
      delete material.oauth;
      delete material.oauthClient;
      material.oauthGeneration = (material.oauthGeneration ?? 0) + 1;
      const prepared = await deps.secrets.put(
        JSON.stringify(material),
        computerContext(actor, "mcp", operation),
      );
      return { ...srv, secret, prepared, clearing: false };
    }),
  );
}

export async function listMcpOAuthClients(
  deps: Pick<RouterDeps, "prisma" | "secrets">,
  actor: Actor,
): Promise<McpOAuthClientSummary[]> {
  const rows = await deps.prisma.mcpOAuthClient.findMany({
    where: { userId: actor.userId },
    include: { _count: { select: { mcpServers: true } } },
    orderBy: [{ name: "asc" }, { createdAt: "asc" }],
  });
  const secretIds = rows.flatMap((row) => (row.secretId ? [row.secretId] : []));
  const secrets = secretIds.length
    ? await deps.prisma.secret.findMany({
        where: { id: { in: secretIds }, userId: actor.userId, spaceId: null },
        select: { id: true, ciphertext: true },
      })
    : [];
  const secretById = new Map(secrets.map((secret) => [secret.id, secret]));
  return Promise.all(
    rows.map(async (row) => {
      const secret = row.secretId ? (secretById.get(row.secretId) ?? null) : null;
      const payload = await readSecretJson<McpOAuthClientSecretPayload>(deps, secret);
      return dtoOf(row, Boolean(payload.client_secret), row._count.mcpServers);
    }),
  );
}

export async function createMcpOAuthClient(
  deps: Pick<RouterDeps, "prisma" | "secrets" | "remoteConnectors" | "env">,
  actor: Actor,
  input: McpOAuthClientCreateInput,
): Promise<McpOAuthClientSummary> {
  if (input.authorizationServer) {
    await assertMcpRemoteEndpoint(input.authorizationServer, deps);
  }
  const authorizationServer = input.authorizationServer
    ? new URL(input.authorizationServer).href
    : null;
  const payload = buildPayload(input);
  const stored =
    Object.keys(payload).length > 0
      ? await deps.secrets.put(
          JSON.stringify(payload),
          computerContext(actor, "mcp", "mcp.oauthClients.create"),
        )
      : null;
  const row = await persistPreparedSecret(deps.prisma, deps.secrets, stored ?? undefined, () =>
    deps.prisma.$transaction(async (tx) => {
      if (stored) {
        await tx.secret.create({
          data: {
            id: stored.id,
            userId: actor.userId,
            spaceId: null,
            organizationId: null,
            kind: MCP_OAUTH_CLIENT_SECRET_KIND,
            ciphertext: stored.ciphertext,
          },
        });
      }
      return tx.mcpOAuthClient.create({
        data: {
          userId: actor.userId,
          name: input.name,
          clientId: input.clientId,
          authorizationServer,
          secretId: stored?.id ?? null,
        },
      });
    }),
  );
  return dtoOf(row, Boolean(payload.client_secret), 0);
}

export async function updateMcpOAuthClient(
  deps: Pick<RouterDeps, "prisma" | "secrets">,
  actor: Actor,
  input: McpOAuthClientUpdateInput,
): Promise<McpOAuthClientSummary> {
  return retry(async () => {
    const existing = await deps.prisma.mcpOAuthClient.findFirst({
      where: { id: input.id, userId: actor.userId },
      include: { _count: { select: { mcpServers: true } } },
    });
    if (!existing) throw new IsolationError();
    const existingSecret = existing.secretId
      ? await deps.prisma.secret.findFirst({
          where: { id: existing.secretId, userId: actor.userId, spaceId: null },
          select: { id: true, ciphertext: true },
        })
      : null;
    const existingPayload = await readSecretJson<McpOAuthClientSecretPayload>(deps, existingSecret);

    const nextName = input.name ?? existing.name;
    const nextClientId = input.clientId ?? existing.clientId;
    const clientIdChanged = nextClientId !== existing.clientId;
    const nextClientSecret = input.clearSecret
      ? undefined
      : input.clientSecret !== undefined
        ? input.clientSecret
        : existingPayload.client_secret;
    const nextScope = input.scope !== undefined ? input.scope || undefined : existingPayload.scope;
    const nextAuthorizationParams =
      input.authorizationParams !== undefined
        ? input.authorizationParams || undefined
        : existingPayload.authorization_params;
    const credentialsChanged =
      clientIdChanged ||
      nextClientSecret !== existingPayload.client_secret ||
      nextScope !== existingPayload.scope ||
      nextAuthorizationParams !== existingPayload.authorization_params;

    // Renaming only keeps linked servers' OAuth tokens and revisions intact.
    if (!credentialsChanged) {
      const updated = await deps.prisma.$transaction(async (tx) => {
        await lockMcpOAuthClient(tx, existing.id);
        const current = await tx.mcpOAuthClient.findFirst({
          where: { id: existing.id, userId: actor.userId },
          select: { id: true, clientId: true, secretId: true, authorizationServer: true },
        });
        if (!current) throw new IsolationError();
        if (
          current.clientId !== existing.clientId ||
          current.secretId !== existing.secretId ||
          current.authorizationServer !== existing.authorizationServer
        )
          return null;
        return tx.mcpOAuthClient.update({
          where: { id: existing.id },
          data: { name: nextName },
          include: { _count: { select: { mcpServers: true } } },
        });
      });
      if (!updated) throw conflictError();
      return dtoOf(updated, Boolean(existingPayload.client_secret), updated._count.mcpServers);
    }

    const nextPayload = buildPayload({
      clientSecret: nextClientSecret,
      scope: nextScope,
      authorizationParams: nextAuthorizationParams,
    });
    const nextAuthorizationServer = clientIdChanged ? null : existing.authorizationServer;
    const storedClientSecret =
      Object.keys(nextPayload).length > 0
        ? await deps.secrets.put(
            JSON.stringify(nextPayload),
            computerContext(actor, "mcp", "mcp.oauthClients.update"),
          )
        : null;
    const linkedServers = await prepareLinkedServerClears(
      deps,
      actor,
      existing.id,
      "mcp.oauthClients.update",
    );
    const preparedSecrets = [
      ...(storedClientSecret ? [storedClientSecret] : []),
      ...linkedServers.flatMap((srv) => (srv.prepared ? [srv.prepared] : [])),
    ];

    const updated = await persistPreparedSecret(deps.prisma, deps.secrets, preparedSecrets, () =>
      deps.prisma.$transaction(async (tx) => {
        await lockMcpOAuthClient(tx, existing.id);
        const current = await tx.mcpOAuthClient.findFirst({
          where: { id: existing.id, userId: actor.userId },
          select: { id: true, clientId: true, secretId: true, authorizationServer: true },
        });
        if (!current) throw new IsolationError();
        if (
          current.clientId !== existing.clientId ||
          current.secretId !== existing.secretId ||
          current.authorizationServer !== existing.authorizationServer
        )
          return null;
        if (current.secretId) {
          const currentSecret = await tx.secret.findFirst({
            where: { id: current.secretId, userId: actor.userId, spaceId: null },
            select: { ciphertext: true },
          });
          if (currentSecret?.ciphertext !== existingSecret?.ciphertext) return null;
        }
        const currentLinked = await tx.mcpServer.findMany({
          where: { oauthClientRefId: existing.id, userId: actor.userId },
          orderBy: { id: "asc" },
          select: { id: true, revision: true, secretId: true },
        });
        if (
          currentLinked.length !== linkedServers.length ||
          currentLinked.some(
            (srv, index) =>
              srv.id !== linkedServers[index]?.id ||
              srv.revision !== linkedServers[index]?.revision ||
              srv.secretId !== linkedServers[index]?.secretId,
          )
        )
          return null;
        for (const srv of linkedServers) {
          await lockMcpOAuthMaterial(tx, srv.id);
          if (srv.secretId) {
            const currentSrvSecret = await tx.secret.findFirst({
              where: { id: srv.secretId, ...serverSecretIn(actor) },
              select: { ciphertext: true },
            });
            if (currentSrvSecret?.ciphertext !== srv.secret?.ciphertext) return null;
          }
        }
        if (linkedServers.length > 0) {
          await tx.mcpOAuthSession.deleteMany({
            where: {
              serverId: { in: linkedServers.map((srv) => srv.id) },
              userId: actor.userId,
            },
          });
        }
        if (storedClientSecret) {
          await tx.secret.create({
            data: {
              id: storedClientSecret.id,
              userId: actor.userId,
              spaceId: null,
              organizationId: null,
              kind: MCP_OAUTH_CLIENT_SECRET_KIND,
              ciphertext: storedClientSecret.ciphertext,
            },
          });
        }
        const nextRow = await tx.mcpOAuthClient.update({
          where: { id: existing.id },
          data: {
            name: nextName,
            clientId: nextClientId,
            authorizationServer: nextAuthorizationServer,
            secretId: storedClientSecret?.id ?? null,
          },
          include: { _count: { select: { mcpServers: true } } },
        });
        if (existing.secretId) {
          await tx.secret.deleteMany({
            where: { id: existing.secretId, userId: actor.userId, spaceId: null },
          });
        }
        for (const srv of linkedServers) {
          if (srv.prepared) {
            await tx.secret.create({
              data: {
                id: srv.prepared.id,
                ...(await serverSecretOwner(tx, srv, actor)),
                kind: "mcp",
                ciphertext: srv.prepared.ciphertext,
              },
            });
          }
          await tx.mcpServer.update({
            where: { id: srv.id },
            data: {
              secretId: srv.prepared?.id ?? null,
              revision: { increment: 1 },
              healthStatus: "unknown",
              healthMessage: null,
              healthToolCount: null,
              healthCheckedAt: null,
            },
          });
          if (srv.secretId) {
            await tx.secret.deleteMany({
              where: { id: srv.secretId, ...serverSecretIn(actor) },
            });
          }
        }
        return nextRow;
      }),
    );
    if (!updated) throw conflictError();
    return dtoOf(updated, Boolean(nextPayload.client_secret), updated._count.mcpServers);
  }, CONFLICT_RETRY);
}

export async function removeMcpOAuthClient(
  deps: Pick<RouterDeps, "prisma" | "secrets">,
  actor: Actor,
  id: string,
): Promise<{ ok: true }> {
  return retry(async () => {
    const existing = await deps.prisma.mcpOAuthClient.findFirst({
      where: { id, userId: actor.userId },
      select: { id: true, secretId: true },
    });
    if (!existing) throw new IsolationError();
    const linkedServers = await prepareLinkedServerClears(
      deps,
      actor,
      existing.id,
      "mcp.oauthClients.remove",
    );
    const preparedSecrets = linkedServers.flatMap((srv) => (srv.prepared ? [srv.prepared] : []));
    const removed = await persistPreparedSecret(deps.prisma, deps.secrets, preparedSecrets, () =>
      deps.prisma.$transaction(async (tx) => {
        await lockMcpOAuthClient(tx, existing.id);
        const current = await tx.mcpOAuthClient.findFirst({
          where: { id: existing.id, userId: actor.userId },
          select: { id: true, secretId: true },
        });
        if (!current) throw new IsolationError();
        if (current.secretId !== existing.secretId) return false;
        const currentLinked = await tx.mcpServer.findMany({
          where: { oauthClientRefId: existing.id, userId: actor.userId },
          orderBy: { id: "asc" },
          select: { id: true, revision: true, secretId: true },
        });
        if (
          currentLinked.length !== linkedServers.length ||
          currentLinked.some(
            (srv, index) =>
              srv.id !== linkedServers[index]?.id ||
              srv.revision !== linkedServers[index]?.revision ||
              srv.secretId !== linkedServers[index]?.secretId,
          )
        )
          return false;
        for (const srv of linkedServers) {
          await lockMcpOAuthMaterial(tx, srv.id);
          if (srv.secretId) {
            const currentSrvSecret = await tx.secret.findFirst({
              where: { id: srv.secretId, ...serverSecretIn(actor) },
              select: { ciphertext: true },
            });
            if (currentSrvSecret?.ciphertext !== srv.secret?.ciphertext) return false;
          }
        }
        if (linkedServers.length > 0) {
          await tx.mcpOAuthSession.deleteMany({
            where: {
              serverId: { in: linkedServers.map((srv) => srv.id) },
              userId: actor.userId,
            },
          });
        }
        for (const srv of linkedServers) {
          if (srv.prepared) {
            await tx.secret.create({
              data: {
                id: srv.prepared.id,
                ...(await serverSecretOwner(tx, srv, actor)),
                kind: "mcp",
                ciphertext: srv.prepared.ciphertext,
              },
            });
          }
          await tx.mcpServer.update({
            where: { id: srv.id },
            data: {
              oauthClientRefId: null,
              secretId: srv.prepared?.id ?? null,
              revision: { increment: 1 },
              healthStatus: "unknown",
              healthMessage: null,
              healthToolCount: null,
              healthCheckedAt: null,
            },
          });
          if (srv.secretId) {
            await tx.secret.deleteMany({
              where: { id: srv.secretId, ...serverSecretIn(actor) },
            });
          }
        }
        await tx.mcpOAuthClient.delete({ where: { id: existing.id } });
        if (current.secretId) {
          await tx.secret.deleteMany({
            where: { id: current.secretId, userId: actor.userId, spaceId: null },
          });
        }
        return true;
      }),
    );
    if (!removed) throw conflictError();
    return { ok: true as const };
  }, CONFLICT_RETRY);
}
