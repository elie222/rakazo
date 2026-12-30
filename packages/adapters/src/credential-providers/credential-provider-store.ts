import { createHash, randomBytes } from "node:crypto";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { ProviderCatalogItem } from "@rakazo/contracts";
import {
  ProviderCatalogItem as CatalogItemSchema,
  ProviderConnectionId,
  ProviderSharing,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { HeldLease, Prisma, PrismaClient } from "@rakazo/db";
import { advisoryLock, assertLeaseHeld, credentialProviderLock } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { z } from "zod";
import { vaultProvider } from "../providers/credential/configured.js";
import { persistPreparedSecret } from "../secrets/secret-persistence.js";
import { decodeBase64Url } from "./external-credentials.js";

/**
 * Credential provider state, kept as account-level secret rows (no Space) so it needs no table of
 * its own: each person's connections, the items each provider offers, and what each of the person's
 * vaults was last mirrored from. Every row is encrypted.
 */

/** The lease a read or mirror holds: what it saves lands only while it still holds it. */
export type ProviderLease = Pick<HeldLease, "key" | "fence">;

export type ProviderStoreDeps = {
  prisma: PrismaClient;
  secretStore: Pick<SecretStore, "put" | "load" | "delete" | "isRemote">;
};

export const connectionKind = (id: string) => `credential-provider:${id}`;
export const catalogKind = (id: string) => `credential-provider-catalog:${id}`;
export const sharedCatalogKind = (id: string) => `credential-provider-shared-catalog:${id}`;
/** A vault's mirror mark: the account vault's is under "", a Space's under the Space's id. */
export const mirrorKind = (spaceId: string | null) => `credential-provider-mirror:${spaceId ?? ""}`;

const StoredConnection = z.object({
  v: z.literal(1),
  label: z.string(),
  origin: z.string(),
  /** The master key, base64url; absent until a pairing string is made. */
  key: z.string().optional(),
  access: z.object({ token: z.string().min(1), vaultId: z.string().min(1) }).optional(),
  createdAt: z.string(),
  revokedAt: z.string().optional(),
});
export type StoredConnection = z.infer<typeof StoredConnection> & { id: string };

const StoredCatalog = z.object({
  /** The pairing it was read under (see catalogKeyId). */
  keyId: z.string(),
  /** When the provider last answered; null until it first does. */
  syncedAt: z.string().nullable(),
  /** When the provider was last asked, answered or not. */
  triedAt: z.string(),
  items: z.array(CatalogItemSchema),
  sharing: ProviderSharing.optional(),
  /** The provider takes new logins (POST /v1/save). */
  saves: z.literal(true).optional(),
});
export type StoredCatalog = z.infer<typeof StoredCatalog>;

async function readRow(
  deps: ProviderStoreDeps,
  userId: string,
  kind: string,
): Promise<string | undefined> {
  const row = await deps.prisma.secret.findFirst({
    where: { userId, spaceId: null, kind },
    orderBy: { createdAt: "desc" },
    select: { id: true, ciphertext: true },
  });
  return row ? deps.secretStore.load(row.ciphertext, row.id) : undefined;
}

async function readParsed<T>(
  deps: ProviderStoreDeps,
  userId: string,
  kind: string,
  schema: z.ZodType<T>,
): Promise<T | undefined> {
  const plaintext = await readRow(deps, userId, kind);
  if (plaintext === undefined) return undefined;
  try {
    return schema.parse(JSON.parse(plaintext));
  } catch {
    getLogger().warn("credential provider state could not be read", { kind: kind.split(":")[0] });
    return undefined;
  }
}

const lockKind = (tx: Pick<PrismaClient, "$queryRaw">, userId: string, kind: string) =>
  advisoryLock(tx, credentialProviderLock(kind, userId));

/**
 * Replaces the row of this kind, so there is one at most. `limit` makes it a create that fails
 * once the person has that many rows of the kind's prefix, counted under a per-person lock.
 * `lease` makes it write only while that lease is still held.
 */
async function writeRow(
  deps: ProviderStoreDeps,
  scope: { userId: string; spaceId: string },
  kind: string,
  value: unknown,
  {
    limit,
    requires,
    lease,
  }: { limit?: { prefix: string; max: number }; requires?: string; lease?: ProviderLease } = {},
): Promise<void> {
  const id = randomBytes(12).toString("hex");
  const stored = await deps.secretStore.put(
    JSON.stringify(value),
    {
      operationId: id,
      traceId: id,
      userId: scope.userId,
      spaceId: scope.spaceId,
      signal: new AbortController().signal,
    },
    { recordId: id },
  );
  const replace = async (tx: Prisma.TransactionClient) => {
    if (lease) await assertLeaseHeld(tx, lease);
    if (limit) {
      await lockKind(tx, scope.userId, limit.prefix);
      const kinds = await tx.secret.findMany({
        where: { userId: scope.userId, spaceId: null, kind: { startsWith: limit.prefix } },
        select: { kind: true },
      });
      if (new Set(kinds.map((row) => row.kind)).size >= limit.max)
        throw new ConnectionLimitError(limit.max);
    }
    // Writes of one kind take turns, or two at once would each insert a row beside the one they read.
    await lockKind(tx, scope.userId, kind);
    // Disconnect locks both kinds. A late read cannot recreate its catalog after deletion.
    const account = { userId: scope.userId, spaceId: null };
    if (
      requires &&
      !(await tx.secret.findFirst({ where: { ...account, kind: requires }, select: { id: true } }))
    )
      throw new ProviderNotFoundError();
    const old = await tx.secret.findMany({
      where: { ...account, kind },
      select: { id: true, ciphertext: true },
    });
    await tx.secret.deleteMany({ where: { id: { in: old.map((row) => row.id) } } });
    await tx.secret.create({
      data: { id, ...account, kind, ciphertext: stored.ciphertext },
    });
    return old;
  };
  const replaced = await persistPreparedSecret(deps.prisma, deps.secretStore, stored, () =>
    deps.prisma.$transaction(replace),
  );
  for (const row of replaced)
    await bestEffort(
      "delete replaced provider state",
      deps.secretStore.delete(row.ciphertext, row.id),
    );
}

export async function deleteProviderRows(
  deps: ProviderStoreDeps,
  userId: string,
  kinds: string[],
): Promise<void> {
  const rows = await deps.prisma.$transaction(async (tx) => {
    for (const kind of [...kinds].sort()) await lockKind(tx, userId, kind);
    const found = await tx.secret.findMany({
      where: { userId, spaceId: null, kind: { in: kinds } },
      select: { id: true, ciphertext: true },
    });
    await tx.secret.deleteMany({ where: { id: { in: found.map((row) => row.id) } } });
    return found;
  });
  for (const row of rows)
    await bestEffort("delete provider state", deps.secretStore.delete(row.ciphertext, row.id));
}

export async function listConnections(
  deps: ProviderStoreDeps,
  userId: string,
): Promise<StoredConnection[]> {
  const rows = await deps.prisma.secret.findMany({
    where: { userId, spaceId: null, kind: { startsWith: connectionKind("") } },
    orderBy: { createdAt: "asc" },
    select: { kind: true },
  });
  const connections: StoredConnection[] = [];
  for (const id of new Set(rows.map((row) => row.kind.slice(connectionKind("").length)))) {
    const connection = await loadConnection(deps, userId, id);
    if (connection) connections.push(connection);
  }
  return connections;
}

export async function loadConnection(
  deps: ProviderStoreDeps,
  userId: string,
  id: string,
): Promise<StoredConnection | undefined> {
  if (!ProviderConnectionId.safeParse(id).success) return undefined;
  const stored = await readParsed(deps, userId, connectionKind(id), StoredConnection);
  return stored ? { ...stored, id } : undefined;
}

export class ConnectionLimitError extends ClientError {
  constructor(max: number) {
    super("BAD_REQUEST", `Disconnect a provider first; up to ${max} can be connected.`);
    this.name = "ConnectionLimitError";
  }
}

/** Adds a connection unless the person already has `max`, even when two are added at once. */
export async function createConnection(
  deps: ProviderStoreDeps,
  scope: { userId: string; spaceId: string },
  connection: StoredConnection,
  max: number,
): Promise<void> {
  const { id, ...value } = connection;
  await writeRow(deps, scope, connectionKind(id), StoredConnection.parse(value), {
    limit: { prefix: connectionKind(""), max },
  });
}

export class ProviderNotFoundError extends ClientError {
  constructor() {
    super("NOT_FOUND", "Provider not found");
    this.name = "ProviderNotFoundError";
  }
}

/** Replaces a connection, only while it is still there: one disconnected meanwhile stays gone. */
export async function saveConnection(
  deps: ProviderStoreDeps,
  scope: { userId: string; spaceId: string },
  connection: StoredConnection,
): Promise<void> {
  const { id, ...value } = connection;
  await writeRow(deps, scope, connectionKind(id), StoredConnection.parse(value), {
    requires: connectionKind(id),
  });
}

/** The connection's master key, when it was paired and not revoked. */
export function connectionKey(connection: StoredConnection): Buffer | undefined {
  if (connection.revokedAt || connection.access || !connection.key) return undefined;
  const key = decodeBase64Url(connection.key);
  return key?.length === 32 ? key : undefined;
}

export function credentialProviderAuth(connection: StoredConnection) {
  if (connection.revokedAt) return undefined;
  if (connection.access) {
    const provider = vaultProvider(connection.origin);
    return provider && { provider, access: connection.access };
  }
  const key = connectionKey(connection);
  return key && { key };
}

/** Names the key a list was read under, without keeping the key itself. */
const catalogKeyId = (connection: StoredConnection) =>
  createHash("sha256")
    .update(connection.access ? JSON.stringify(connection.access) : (connection.key ?? ""))
    .digest("base64url");

/**
 * The connection's saved list, when it was read under the connection's current key: once paired
 * again, the provider has no new key yet, so what it listed under the old one is not shown as
 * synced, even from a read that finishes after the pairing.
 */
export async function loadCatalog(
  deps: ProviderStoreDeps,
  userId: string,
  connection: StoredConnection,
): Promise<StoredCatalog | undefined> {
  const keyId = catalogKeyId(connection);
  const shared = await readParsed(deps, userId, sharedCatalogKind(connection.id), StoredCatalog);
  if (shared?.keyId === keyId) return shared;
  const saved = await readParsed(deps, userId, catalogKind(connection.id), StoredCatalog);
  return saved?.keyId === keyId ? saved : undefined;
}

/** Saves what the provider listed, answering under the key `connection` holds. */
export async function saveCatalog(
  deps: ProviderStoreDeps,
  scope: { userId: string; spaceId: string },
  connection: StoredConnection,
  items: ProviderCatalogItem[],
  lease: ProviderLease,
  saves = false,
  sharing?: ProviderSharing,
): Promise<StoredCatalog> {
  const now = new Date().toISOString();
  const catalog: StoredCatalog = {
    keyId: catalogKeyId(connection),
    syncedAt: now,
    triedAt: now,
    items,
    ...(saves && { saves: true as const }),
    ...(sharing && { sharing }),
  };
  await writeRow(
    deps,
    scope,
    sharing ? sharedCatalogKind(connection.id) : catalogKind(connection.id),
    catalog,
    { lease, requires: connectionKind(connection.id) },
  );
  return catalog;
}

/** Notes that the provider was asked and did not answer, keeping what it last listed. */
export async function saveCatalogFailure(
  deps: ProviderStoreDeps,
  scope: { userId: string; spaceId: string },
  connection: StoredConnection,
  lease: ProviderLease,
): Promise<void> {
  const saved = await loadCatalog(deps, scope.userId, connection);
  await writeRow(
    deps,
    scope,
    saved?.sharing ? sharedCatalogKind(connection.id) : catalogKind(connection.id),
    {
      keyId: catalogKeyId(connection),
      syncedAt: saved?.syncedAt ?? null,
      triedAt: new Date().toISOString(),
      items: saved?.items ?? [],
      ...(saved?.sharing && { sharing: saved.sharing }),
      ...(saved?.saves && { saves: true as const }),
    },
    { lease, requires: connectionKind(connection.id) },
  );
}

const StoredMirror = z.object({ mark: z.string() });

/** What the vault was last mirrored from (see mirrorProviderLogins). */
export async function loadMirrorMark(
  deps: ProviderStoreDeps,
  userId: string,
  spaceId: string | null,
): Promise<string | undefined> {
  return (await readParsed(deps, userId, mirrorKind(spaceId), StoredMirror))?.mark;
}

export async function saveMirrorMark(
  deps: ProviderStoreDeps,
  scope: { userId: string; spaceId: string },
  vaultSpaceId: string | null,
  mark: string,
  lease: ProviderLease,
): Promise<void> {
  await writeRow(deps, scope, mirrorKind(vaultSpaceId), { mark }, { lease });
}
