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
import type { Prisma } from "@rakazo/db";
import {
  IsolationError,
  runAsSystem,
  runAsSystemInTransaction,
  serverSecretOwner,
} from "@rakazo/db";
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
/**
 * A saved client is the user's across their Spaces, so changing it signs out its servers in every
 * one of them, including Spaces the caller's tenant context cannot see.
 */
const LINKED_SERVERS_REASON = "sign out every server linked to a changed saved OAuth client";
/** Linked servers are only ever personal, so their secrets are the owner's in any of their Spaces. */
const linkedServerSecret = (actor: Actor, id: string) => ({
  id,
  userId: actor.userId,
  organizationId: null,
});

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

type StoredSecret = { id: string; ciphertext: string };

type LinkedServerSnapshot = {
  id: string;
  revision: number;
  secretId: string | null;
  spaceId: string | null;
  allSpaces: boolean;
  organizationId: string | null;
  secret: StoredSecret | null;
  prepared: StoredSecret;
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
  // A store that cannot open the secret fails the call: read as empty, it would be written back
  // without the credentials it holds.
  return secret
    ? (JSON.parse(await deps.secrets.load(secret.ciphertext, secret.id)) as T)
    : ({} as T);
}

/** For display only: a stored secret that cannot be opened still counts, so it can be replaced. */
async function hasClientSecret(
  deps: Pick<RouterDeps, "secrets">,
  secret: { id: string; ciphertext: string } | null,
): Promise<boolean> {
  return readSecretJson<McpOAuthClientSecretPayload>(deps, secret).then(
    (payload) => Boolean(payload.client_secret),
    () => true,
  );
}

/** A secret row's ciphertext, or null when there is none; rewritten in place by key rotation. */
async function ciphertextOf(
  db: Pick<Prisma.TransactionClient, "secret">,
  where: Prisma.SecretWhereInput,
): Promise<string | null> {
  return (await db.secret.findFirst({ where, select: { ciphertext: true } }))?.ciphertext ?? null;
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
  /** Written for the same save already; dropped with this call's writes if any of them fails. */
  written: StoredSecret[] = [],
): Promise<LinkedServerSnapshot[]> {
  // Every read before any write, so a server that cannot be read leaves nothing written.
  const read = await runAsSystem(LINKED_SERVERS_REASON, async () => {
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
    return Promise.all(
      servers.map(async (srv) => {
        const secret = srv.secretId
          ? await deps.prisma.secret.findFirst({
              where: linkedServerSecret(actor, srv.secretId),
              select: { id: true, ciphertext: true },
            })
          : null;
        // Read as empty, the server would be written back without the credentials it holds.
        if (srv.secretId && !secret) throw new Error("A linked MCP server's secret is missing");
        return { srv, secret, material: await readSecretJson<OAuthMaterial>(deps, secret) };
      }),
    );
  }).catch((error: unknown) =>
    persistPreparedSecret(deps.prisma, deps.secrets, written, () => Promise.reject(error)),
  );
  if (read.length === 0) return [];
  const writes = await Promise.allSettled(
    read.map(async ({ srv, secret, material }): Promise<LinkedServerSnapshot> => {
      delete material.oauth;
      delete material.oauthClient;
      material.oauthGeneration = (material.oauthGeneration ?? 0) + 1;
      const prepared = await deps.secrets.put(
        JSON.stringify(material),
        computerContext(actor, "mcp", operation),
      );
      return { ...srv, secret, prepared };
    }),
  );
  const failed = writes.find((write) => write.status === "rejected");
  if (!failed)
    return writes.flatMap((write) => (write.status === "fulfilled" ? [write.value] : []));
  // The cleanup that follows a refused save drops the copies already written.
  const orphans = [
    ...written,
    ...writes.flatMap((write) => (write.status === "fulfilled" ? [write.value.prepared] : [])),
  ];
  return persistPreparedSecret(deps.prisma, deps.secrets, orphans, () =>
    Promise.reject(failed.reason),
  );
}

/**
 * Replaces each linked server's material with its prepared copy, once every server is locked and
 * still as snapshotted. False when any changed, so the caller retries from a fresh snapshot.
 */
async function applyLinkedServerClears(
  tx: Prisma.TransactionClient,
  actor: Actor,
  clientRefId: string,
  linkedServers: readonly LinkedServerSnapshot[],
  unlink: boolean,
): Promise<boolean> {
  return runAsSystemInTransaction(tx, LINKED_SERVERS_REASON, () =>
    replaceLinkedServerMaterial(tx, actor, clientRefId, linkedServers, unlink),
  );
}

async function replaceLinkedServerMaterial(
  tx: Prisma.TransactionClient,
  actor: Actor,
  clientRefId: string,
  linkedServers: readonly LinkedServerSnapshot[],
  unlink: boolean,
): Promise<boolean> {
  // Locked before the re-read, so a server update that unlinks one meanwhile is seen here.
  for (const srv of linkedServers) await lockMcpOAuthMaterial(tx, srv.id);
  const current = await tx.mcpServer.findMany({
    where: { oauthClientRefId: clientRefId, userId: actor.userId },
    orderBy: { id: "asc" },
    select: { id: true, revision: true, secretId: true },
  });
  if (
    current.length !== linkedServers.length ||
    current.some(
      (srv, index) =>
        srv.id !== linkedServers[index]!.id ||
        srv.revision !== linkedServers[index]!.revision ||
        srv.secretId !== linkedServers[index]!.secretId,
    )
  )
    return false;
  for (const srv of linkedServers) {
    if (
      srv.secretId &&
      (await ciphertextOf(tx, linkedServerSecret(actor, srv.secretId))) !==
        (srv.secret?.ciphertext ?? null)
    )
      return false;
  }
  if (linkedServers.length === 0) return true;
  await tx.mcpOAuthSession.deleteMany({
    where: { serverId: { in: linkedServers.map((srv) => srv.id) }, userId: actor.userId },
  });
  for (const srv of linkedServers) {
    await tx.secret.create({
      data: {
        id: srv.prepared.id,
        ...(await serverSecretOwner(tx, srv, {
          userId: actor.userId,
          spaceId: srv.spaceId ?? actor.spaceId,
        })),
        kind: "mcp",
        ciphertext: srv.prepared.ciphertext,
      },
    });
    await tx.mcpServer.update({
      where: { id: srv.id },
      data: {
        ...(unlink ? { oauthClientRefId: null } : {}),
        secretId: srv.prepared.id,
        revision: { increment: 1 },
        healthStatus: "unknown",
        healthMessage: null,
        healthToolCount: null,
        healthCheckedAt: null,
      },
    });
    if (srv.secretId)
      await tx.secret.deleteMany({ where: linkedServerSecret(actor, srv.secretId) });
  }
  return true;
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
      return dtoOf(row, await hasClientSecret(deps, secret), row._count.mcpServers);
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
    });
    if (!existing) throw new IsolationError();
    const ownSecret = { userId: actor.userId, spaceId: null };
    const existingSecret = existing.secretId
      ? await deps.prisma.secret.findFirst({
          where: { id: existing.secretId, ...ownSecret },
          select: { id: true, ciphertext: true },
        })
      : null;
    // A rename never opens the secret, so one that cannot be read can still be renamed.
    const touchesCredentials =
      input.clientId !== undefined ||
      input.clientSecret !== undefined ||
      Boolean(input.clearSecret) ||
      input.scope !== undefined ||
      input.authorizationParams !== undefined;
    const existingPayload: McpOAuthClientSecretPayload = touchesCredentials
      ? await readSecretJson(deps, existingSecret)
      : {};

    const nextClientId = input.clientId ?? existing.clientId;
    const nextPayload = buildPayload({
      clientSecret: input.clearSecret
        ? undefined
        : (input.clientSecret ?? existingPayload.client_secret),
      scope: input.scope !== undefined ? input.scope : existingPayload.scope,
      authorizationParams:
        input.authorizationParams !== undefined
          ? input.authorizationParams
          : existingPayload.authorization_params,
    });
    // Tokens belong to the client that obtained them, so new credentials sign linked servers out.
    const credentialsChanged =
      nextClientId !== existing.clientId ||
      JSON.stringify(nextPayload) !==
        JSON.stringify(
          buildPayload({
            clientSecret: existingPayload.client_secret,
            scope: existingPayload.scope,
            authorizationParams: existingPayload.authorization_params,
          }),
        );
    const stored =
      credentialsChanged && Object.keys(nextPayload).length > 0
        ? await deps.secrets.put(
            JSON.stringify(nextPayload),
            computerContext(actor, "mcp", "mcp.oauthClients.update"),
          )
        : null;
    const linkedServers = credentialsChanged
      ? await prepareLinkedServerClears(
          deps,
          actor,
          existing.id,
          "mcp.oauthClients.update",
          stored ? [stored] : [],
        )
      : [];
    const prepared = [...(stored ? [stored] : []), ...linkedServers.map((srv) => srv.prepared)];

    const updated = await persistPreparedSecret(deps.prisma, deps.secrets, prepared, () =>
      deps.prisma.$transaction(async (tx) => {
        await lockMcpOAuthClient(tx, existing.id);
        const current = await tx.mcpOAuthClient.findFirst({
          where: { id: existing.id, userId: actor.userId },
          select: { clientId: true, secretId: true },
        });
        if (!current) throw new IsolationError();
        if (
          current.clientId !== existing.clientId ||
          current.secretId !== existing.secretId ||
          (current.secretId &&
            (await ciphertextOf(tx, { id: current.secretId, ...ownSecret })) !==
              existingSecret?.ciphertext)
        )
          return null;
        if (
          credentialsChanged &&
          !(await applyLinkedServerClears(tx, actor, existing.id, linkedServers, false))
        )
          return null;
        if (stored)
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
        const row = await tx.mcpOAuthClient.update({
          where: { id: existing.id },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(credentialsChanged ? { clientId: nextClientId, secretId: stored?.id ?? null } : {}),
          },
          include: { _count: { select: { mcpServers: true } } },
        });
        if (credentialsChanged && existing.secretId)
          await tx.secret.deleteMany({
            where: { id: existing.secretId, userId: actor.userId, spaceId: null },
          });
        return row;
      }),
    );
    if (!updated) throw conflictError();
    const hasSecret = touchesCredentials
      ? Boolean(nextPayload.client_secret)
      : await hasClientSecret(deps, existingSecret);
    return dtoOf(updated, hasSecret, updated._count.mcpServers);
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
    const prepared = linkedServers.map((srv) => srv.prepared);
    const removed = await persistPreparedSecret(deps.prisma, deps.secrets, prepared, () =>
      deps.prisma.$transaction(async (tx) => {
        await lockMcpOAuthClient(tx, existing.id);
        const current = await tx.mcpOAuthClient.findFirst({
          where: { id: existing.id, userId: actor.userId },
          select: { secretId: true },
        });
        if (!current) throw new IsolationError();
        if (current.secretId !== existing.secretId) return false;
        if (!(await applyLinkedServerClears(tx, actor, existing.id, linkedServers, true)))
          return false;
        await tx.mcpOAuthClient.delete({ where: { id: existing.id } });
        if (current.secretId)
          await tx.secret.deleteMany({
            where: { id: current.secretId, userId: actor.userId, spaceId: null },
          });
        return true;
      }),
    );
    if (!removed) throw conflictError();
    return { ok: true as const };
  }, CONFLICT_RETRY);
}
