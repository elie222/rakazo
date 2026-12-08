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
import type { RouterContext } from "../routes/context.js";
import { computerContext } from "../routes/shared.js";
import type { McpMaterialUpdate, McpSecretMaterial } from "./mcp-material.js";
import { withStoredInlineClient } from "./mcp-material.js";
import { assertMcpRemoteEndpoint } from "./mcp-servers.js";

const MCP_OAUTH_CLIENT_SECRET_KIND = "mcp_oauth_client";
export const SAVED_CLIENT_PERSONAL_ONLY =
  "Saved OAuth clients can only be used with personal MCP servers.";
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
const LINKED_SERVER_COUNT_REASON = "count the owner's servers linked to a saved OAuth client";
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

type OAuthClientRef = {
  nextRefId: string | null;
  refChanged: boolean;
  savedClientAuthServer: string | null;
  /** The server links a saved client: an existing one, or one this save creates. */
  linked: boolean;
};

/** Resolves and validates the next saved OAuth client reference during an MCP server update. */
export async function resolveUpdatedOAuthClientRef(
  deps: Pick<RouterDeps, "prisma">,
  actor: Actor,
  existing: { organizationId: string | null; oauthClientRefId: string | null },
  config: McpServerConfigInput | { oauthClientRefId?: string | null; oauthClient?: unknown },
  { endpointChanged }: { endpointChanged?: unknown } = {},
): Promise<OAuthClientRef> {
  const next = await nextOAuthClientRef(deps, actor, existing, config);
  // A saved client kept through a move and never bound would bind to the new address's issuer,
  // which never issued it, so it is let go as an unbound typed-in client is.
  const ref: OAuthClientRef =
    endpointChanged &&
    next.nextRefId &&
    next.nextRefId === existing.oauthClientRefId &&
    !next.savedClientAuthServer
      ? { nextRefId: null, refChanged: true, savedClientAuthServer: null, linked: false }
      : next;
  if ("transport" in config && config.transport === "stdio") assertStdioClientBound(ref);
  return ref;
}

/** A stdio server cannot discover an authorization server, so its saved client must name one. */
export function assertStdioClientBound(
  ref: Pick<OAuthClientRef, "linked" | "savedClientAuthServer">,
) {
  if (ref.linked && !ref.savedClientAuthServer)
    throw new ClientError(
      "BAD_REQUEST",
      "Saved OAuth client must have an authorization server for stdio MCP servers.",
    );
}

/**
 * Links the server to its next saved client inside the save's transaction, creating a new one
 * there, and ends sign-ins begun with the client it replaces.
 */
export async function linkUpdatedOAuthClientRef(
  tx: Prisma.TransactionClient,
  actor: Actor,
  serverId: string,
  ref: OAuthClientRef,
  newClient: PreparedMcpOAuthClient | undefined,
): Promise<string | null> {
  const refId = newClient ? (await insertMcpOAuthClient(tx, actor, newClient)).id : ref.nextRefId;
  if (refId && !newClient) {
    const savedClient = await tx.mcpOAuthClient.findFirst({
      where: { id: refId, userId: actor.userId },
      select: { id: true },
    });
    if (!savedClient) throw new IsolationError();
  }
  if (ref.refChanged)
    await tx.mcpOAuthSession.deleteMany({ where: { serverId, userId: actor.userId } });
  return refId;
}

/**
 * Prepares a server save that may create a saved client: its secret is written first and
 * dropped if the save is refused. `link` saves the client in the save's transaction.
 */
export async function withNewMcpOAuthClient<T>(
  deps: Pick<RouterDeps, "prisma" | "secrets" | "remoteConnectors" | "env">,
  actor: Actor,
  draft: McpOAuthClientCreateInput | undefined,
  save: (link: (tx: Prisma.TransactionClient) => Promise<string | undefined>) => Promise<T>,
): Promise<T> {
  const prepared = draft ? await prepareMcpOAuthClient(deps, actor, draft) : undefined;
  return persistPreparedSecret(deps.prisma, deps.secrets, prepared?.stored ?? undefined, () =>
    save(async (tx) => prepared && (await insertMcpOAuthClient(tx, actor, prepared)).id),
  );
}

async function nextOAuthClientRef(
  deps: Pick<RouterDeps, "prisma">,
  actor: Actor,
  existing: { organizationId: string | null; oauthClientRefId: string | null },
  config: McpServerConfigInput | { oauthClientRefId?: string | null; oauthClient?: unknown },
): Promise<OAuthClientRef> {
  if ("newOAuthClient" in config && config.newOAuthClient) {
    if (existing.organizationId !== null)
      throw new ClientError("BAD_REQUEST", SAVED_CLIENT_PERSONAL_ONLY);
    const server = config.newOAuthClient.authorizationServer;
    return {
      nextRefId: null,
      refChanged: true,
      savedClientAuthServer: server ? new URL(server).href : null,
      linked: true,
    };
  }
  // An inline client replaces a saved one, and null removes whichever the server uses.
  const nextRefId =
    "oauthClientRefId" in config && config.oauthClientRefId !== undefined
      ? config.oauthClientRefId
      : "oauthClient" in config && config.oauthClient !== undefined
        ? null
        : (existing.oauthClientRefId ?? null);
  const refChanged = nextRefId !== (existing.oauthClientRefId ?? null);
  if (existing.organizationId !== null && nextRefId) {
    throw new ClientError("BAD_REQUEST", SAVED_CLIENT_PERSONAL_ONLY);
  }
  if (!nextRefId) return { nextRefId, refChanged, savedClientAuthServer: null, linked: false };
  const savedClient = await deps.prisma.mcpOAuthClient.findFirst({
    where: { id: nextRefId, userId: actor.userId },
    select: { id: true, authorizationServer: true },
  });
  if (!savedClient) throw new IsolationError();
  return {
    nextRefId,
    refChanged,
    savedClientAuthServer: savedClient.authorizationServer,
    linked: true,
  };
}

/** Counts in every Space, since changing or removing a client signs out servers in all of them. */
async function linkedServerCounts(
  db: Pick<Prisma.TransactionClient, "mcpServer">,
  userId: string,
  clientIds: string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (clientIds.length === 0) return counts;
  const servers = await db.mcpServer.findMany({
    where: { oauthClientRefId: { in: clientIds }, userId },
    select: { oauthClientRefId: true },
  });
  for (const { oauthClientRefId: id } of servers) if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  return counts;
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
    // Placement moves a server without a new revision, so its secret goes where it is now.
    select: {
      id: true,
      revision: true,
      secretId: true,
      spaceId: true,
      allSpaces: true,
      organizationId: true,
    },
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
  for (const [index, srv] of linkedServers.entries()) {
    const placed = current[index]!;
    await tx.secret.create({
      data: {
        id: srv.prepared.id,
        ...(await serverSecretOwner(tx, placed, {
          userId: actor.userId,
          spaceId: placed.spaceId ?? actor.spaceId,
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
    orderBy: [{ name: "asc" }, { createdAt: "asc" }],
  });
  const counts = await runAsSystem(LINKED_SERVER_COUNT_REASON, () =>
    linkedServerCounts(
      deps.prisma,
      actor.userId,
      rows.map((row) => row.id),
    ),
  );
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
      return dtoOf(row, await hasClientSecret(deps, secret), counts.get(row.id) ?? 0);
    }),
  );
}

type PreparedMcpOAuthClient = {
  input: McpOAuthClientCreateInput;
  authorizationServer: string | null;
  hasSecret: boolean;
  stored: StoredSecret | null;
};

/** Checks a new saved client and writes its secret, ahead of the transaction that saves its row. */
async function prepareMcpOAuthClient(
  deps: Pick<RouterDeps, "secrets" | "remoteConnectors" | "env">,
  actor: Actor,
  draft: McpOAuthClientCreateInput,
  /** The material of the server it is saved from, whose own client it may be. */
  serverMaterial: McpSecretMaterial = {},
): Promise<PreparedMcpOAuthClient> {
  const input = withStoredInlineClient(draft, serverMaterial);
  if (input.authorizationServer) {
    await assertMcpRemoteEndpoint(input.authorizationServer, deps);
  }
  const payload = buildPayload(input);
  return {
    input,
    authorizationServer: input.authorizationServer ? new URL(input.authorizationServer).href : null,
    hasSecret: Boolean(payload.client_secret),
    stored:
      Object.keys(payload).length > 0
        ? await deps.secrets.put(
            JSON.stringify(payload),
            computerContext(actor, "mcp", "mcp.oauthClients.create"),
          )
        : null,
  };
}

/**
 * Writes the secrets a server update stores, a new saved client's included, ahead of its
 * transaction. A failed write drops the ones already written; `written` goes to
 * `persistPreparedSecret` so a refused save drops them too.
 */
export async function writeMcpUpdateSecrets(
  deps: Pick<RouterDeps, "prisma" | "secrets" | "remoteConnectors" | "env">,
  actor: Actor,
  config: McpServerConfigInput,
  update: McpMaterialUpdate,
  /** The server's material when its own client may be the one saved; empty after a move. */
  clientMaterial: McpSecretMaterial,
) {
  const newClient =
    "newOAuthClient" in config && config.newOAuthClient
      ? await prepareMcpOAuthClient(deps, actor, config.newOAuthClient, clientMaterial)
      : undefined;
  let stored: StoredSecret | null = null;
  if (update.action === "store" && Object.keys(update.material).length > 0) {
    const context = computerContext(actor, "mcp", "mcp.update");
    try {
      stored = await deps.secrets.put(JSON.stringify(update.material), context);
    } catch (error) {
      const written = newClient?.stored ?? undefined;
      await persistPreparedSecret(deps.prisma, deps.secrets, written, () => Promise.reject(error));
    }
  }
  const written = [stored, newClient?.stored].filter((secret) => secret != null);
  return { newClient, stored, written };
}

/** Saves a prepared client; run it inside `persistPreparedSecret` so a refusal drops its secret. */
async function insertMcpOAuthClient(
  tx: Prisma.TransactionClient,
  actor: Actor,
  prepared: PreparedMcpOAuthClient,
) {
  if (prepared.stored) {
    await tx.secret.create({
      data: {
        id: prepared.stored.id,
        userId: actor.userId,
        spaceId: null,
        organizationId: null,
        kind: MCP_OAUTH_CLIENT_SECRET_KIND,
        ciphertext: prepared.stored.ciphertext,
      },
    });
  }
  return tx.mcpOAuthClient.create({
    data: {
      userId: actor.userId,
      name: prepared.input.name,
      clientId: prepared.input.clientId,
      authorizationServer: prepared.authorizationServer,
      secretId: prepared.stored?.id ?? null,
    },
  });
}

export async function createMcpOAuthClient(
  deps: Pick<RouterDeps, "prisma" | "secrets" | "remoteConnectors" | "env">,
  actor: Actor,
  input: McpOAuthClientCreateInput,
): Promise<McpOAuthClientSummary> {
  const prepared = await prepareMcpOAuthClient(deps, actor, input);
  const row = await persistPreparedSecret(
    deps.prisma,
    deps.secrets,
    prepared.stored ?? undefined,
    () => deps.prisma.$transaction((tx) => insertMcpOAuthClient(tx, actor, prepared)),
  );
  return dtoOf(row, prepared.hasSecret, 0);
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
    // A new or removed secret replaces one that cannot be read, its scope and parameters with it.
    const replacesSecret = input.clientSecret !== undefined || Boolean(input.clearSecret);
    let unreadable = false;
    const existingPayload: McpOAuthClientSecretPayload = touchesCredentials
      ? await readSecretJson(deps, existingSecret).catch((error: unknown) => {
          if (!replacesSecret) throw error;
          unreadable = true;
          return {};
        })
      : {};

    const nextClientId = input.clientId ?? existing.clientId;
    // A secret is issued for one client ID, so a new ID cannot silently keep the old one.
    if (
      nextClientId !== existing.clientId &&
      existingPayload.client_secret &&
      input.clientSecret === undefined &&
      !input.clearSecret
    )
      throw new ClientError(
        "BAD_REQUEST",
        "Enter the new client's secret, or remove the saved secret, when changing the client ID.",
      );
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
      unreadable ||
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
        });
        const counts = await runAsSystemInTransaction(tx, LINKED_SERVER_COUNT_REASON, () =>
          linkedServerCounts(tx, actor.userId, [existing.id]),
        );
        if (credentialsChanged && existing.secretId)
          await tx.secret.deleteMany({
            where: { id: existing.secretId, userId: actor.userId, spaceId: null },
          });
        return { row, serverCount: counts.get(existing.id) ?? 0 };
      }),
    );
    if (!updated) throw conflictError();
    const hasSecret = touchesCredentials
      ? Boolean(nextPayload.client_secret)
      : await hasClientSecret(deps, existingSecret);
    return dtoOf(updated.row, hasSecret, updated.serverCount);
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

/** The saved OAuth client procedures. */
export function mcpOAuthClientRoutes(
  deps: Pick<RouterDeps, "prisma" | "secrets" | "remoteConnectors" | "env">,
  authed: RouterContext["authed"],
) {
  return {
    list: authed.mcp.oauthClients.list.handler(({ context }) =>
      listMcpOAuthClients(deps, context.actor),
    ),
    create: authed.mcp.oauthClients.create.handler(({ context, input }) =>
      createMcpOAuthClient(deps, context.actor, input),
    ),
    update: authed.mcp.oauthClients.update.handler(({ context, input }) =>
      updateMcpOAuthClient(deps, context.actor, input),
    ),
    remove: authed.mcp.oauthClients.remove.handler(({ context, input }) =>
      removeMcpOAuthClient(deps, context.actor, input.id),
    ),
  };
}
