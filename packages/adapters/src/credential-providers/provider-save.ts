import { createHash, randomBytes } from "node:crypto";
import type { ProviderSaveState, SettingsScope } from "@rakazo/contracts";
import {
  ANY_LOGIN_BOT,
  authenticatorKey,
  ProviderSaveState as ProviderSaveStateSchema,
} from "@rakazo/contracts";
import { ClientError, deadlineSignal } from "@rakazo/core";
import { LeaseHeldError, recordSecurityEvent, vaultChangesScope, withLease } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import * as z from "zod";
import { vaultFields } from "../secrets/vault/vault-access.js";
import type { ProviderLease, StoredConnection } from "./credential-provider-store.js";
import {
  connectionKey,
  deleteProviderRows,
  listConnections,
  loadConnection,
  readProviderRow,
  writeProviderRow,
} from "./credential-provider-store.js";
import type { ProviderPairing } from "./external-credentials.js";
import {
  CredentialProviderError,
  credentialProviderOriginsFor,
  ProviderUnreachableError,
} from "./external-credentials.js";
import { strictLoginBotAttested } from "./external-login-use.js";
import type { ProviderSyncDeps } from "./provider-logins-sync.js";
import {
  fetchProviderCatalog,
  mirrorProviderLogins,
  providerLoginForItem,
} from "./provider-logins-sync.js";
import type { ProviderSaveField, ProviderSaveStatus } from "./provider-save-client.js";
import { providerSaveStatus, providerSaves, requestProviderSave } from "./provider-save-client.js";

/**
 * A person's save of a new login into a paired provider, which writes it only once its owner
 * approves it on the provider's machine. Rakazo keeps one encrypted row per save with labels only,
 * never a value, and asks the provider how it went while someone watches. Once it is saved, the
 * provider's catalog is read again and the vault gets the login the way it gets every listed item.
 */

export type SaveOwner = { userId: string; spaceId: string; vault?: SettingsScope };

const SAVE_PREFIX = "credential-provider-save:";
const saveKind = (requestId: string) => `${SAVE_PREFIX}${requestId}`;
const PENDING_MAX = 3;
const HOURLY_MAX = 10;
/** The protocol asks clients to ask about one save no more often than this. */
const CHECK_EVERY_MS = 10_000;
/** Ended saves are kept this long: what the page shows, and the hourly count. */
const ENDED_KEPT_MS = 60 * 60_000;
/** How long a read waits for the providers it asks. */
const WAIT_MS = 3_000;
/** How long a save whose expiry never arrived is waited for. */
const UNANSWERED_MS = 15 * 60_000;

const StoredSave = z.object({
  v: z.literal(1),
  requestId: z.string(),
  connectionId: z.string(),
  /** The pairing it was sent under; a provider paired again no longer knows it. */
  keyId: z.string(),
  spaceId: z.string(),
  vault: z.enum(["account", "space"]).optional(),
  /** The vault the login goes to: the account's (null) or a Space's. */
  vaultSpaceId: z.string().nullable(),
  title: z.string(),
  site: z.string(),
  bot: z.string(),
  state: ProviderSaveStateSchema,
  code: z.string().nullable(),
  expiresAt: z.string().nullable(),
  checkedAt: z.string(),
  createdAt: z.string(),
  endedAt: z.string().optional(),
  /** The vault login made from the saved item. */
  login: z.string().optional(),
});
export type StoredSave = z.infer<typeof StoredSave>;

/** When the provider stops holding a save: its stated expiry, or a default when none arrived. */
const expiryOf = (save: StoredSave) =>
  save.expiresAt ? Date.parse(save.expiresAt) : Date.parse(save.createdAt) + UNANSWERED_MS;

export class ProviderSaveRefusedError extends ClientError {
  constructor(kind: "BAD_REQUEST" | "NOT_FOUND" | "TOO_MANY_REQUESTS", message: string) {
    super(kind, message);
    this.name = "ProviderSaveRefusedError";
  }
}

const keyIdOf = (connection: StoredConnection) =>
  createHash("sha256")
    .update(connection.key ?? "")
    .digest("base64url");

function pairingOf(userId: string, connection: StoredConnection): ProviderPairing | undefined {
  const key = connectionKey(connection);
  return key && { connectionId: connection.id, userId, origin: connection.origin, key };
}

/** Paired providers the deployment still allows for this person. */
async function allowedConnections(deps: ProviderSyncDeps, userId: string) {
  const origins = credentialProviderOriginsFor(userId);
  return (await listConnections(deps, userId)).filter(
    (connection) => connectionKey(connection) && origins.includes(connection.origin),
  );
}

/** Paired, allowed providers that save, and the person's strict login bots in this Space. */
export async function providerSaveTargets(deps: ProviderSyncDeps, owner: SaveOwner) {
  const connections = await allowedConnections(deps, owner.userId);
  if (!connections.length) return { providers: [], bots: [] };
  const signal = deadlineSignal(WAIT_MS);
  const saving = await Promise.all(
    connections.map((connection) => {
      const pairing = pairingOf(owner.userId, connection);
      if (!pairing) return false;
      // One that answers too late is left out.
      return providerSaves(pairing, { signal }).catch((error: unknown) => {
        if (signal.aborted) return false;
        throw error;
      });
    }),
  );
  const bots = await deps.prisma.bot.findMany({
    where: { userId: owner.userId, spaceId: owner.spaceId, archivedAt: null },
    select: { id: true, name: true },
    orderBy: { createdAt: "asc" },
  });
  const strict = await Promise.all(
    bots.map((bot) => strictLoginBotAttested(deps, { ...owner, botId: bot.id })),
  );
  return {
    providers: connections
      .filter((_, index) => saving[index])
      .map((connection) => ({ connectionId: connection.id, label: connection.label })),
    bots: bots
      .filter((_, index) => strict[index])
      .map((bot) => ({ botId: bot.id, name: bot.name })),
  };
}

/**
 * A login's fields as the protocol names them: the first visible one is its username, the first
 * hidden one its password, the others keep their labels. By position, since the apps' own default
 * labels are translated.
 */
export function providerSaveFields(fields: readonly ProviderSaveField[]): ProviderSaveField[] {
  const username = fields.findIndex((field) => !field.hidden);
  const password = fields.findIndex((field) => field.hidden);
  return fields.map((field, index) => {
    if (index === username) return { ...field, label: "username" };
    if (index === password) return { ...field, label: "password" };
    const label = field.label.trim();
    if (["username", "password"].includes(label.toLowerCase()))
      throw new ProviderSaveRefusedError("BAD_REQUEST", `Rename the field ${label}.`);
    return { ...field, label };
  });
}

/** The authenticator key as a setup link, keeping its algorithm, digits and period. */
function providerSaveOtp(otp: string, title: string): string {
  const key = authenticatorKey(otp);
  if (!key) throw new ProviderSaveRefusedError("BAD_REQUEST", "Check the authenticator key.");
  const params = new URLSearchParams({
    secret: key.secret,
    algorithm: key.algorithm.toUpperCase(),
    digits: String(key.digits),
    period: String(key.period),
  });
  return `otpauth://totp/${encodeURIComponent(title)}?${params}`;
}

async function listSaveRows(deps: ProviderSyncDeps, userId: string): Promise<StoredSave[]> {
  const rows = await deps.prisma.secret.findMany({
    where: { userId, spaceId: null, kind: { startsWith: SAVE_PREFIX } },
    select: { kind: true },
  });
  const saves = await Promise.all(
    [...new Set(rows.map((row) => row.kind))].map((kind) =>
      readProviderRow(deps, userId, kind, StoredSave),
    ),
  );
  return saves.filter((save) => save !== undefined);
}

function writeSave(
  deps: ProviderSyncDeps,
  userId: string,
  save: StoredSave,
  lease?: ProviderLease,
) {
  return writeProviderRow(
    deps,
    { userId, spaceId: save.spaceId },
    saveKind(save.requestId),
    StoredSave.parse(save),
    lease ? { lease } : {},
  );
}

function saveEvent(
  userId: string,
  save: StoredSave,
  type: "credential.created" | "credential.changed",
  result: string,
) {
  return bestEffort(
    "record provider save event",
    recordSecurityEvent({
      type,
      userId,
      spaceId: save.spaceId,
      metadata: {
        kind: "credential_provider_save",
        connectionId: save.connectionId,
        requestId: save.requestId,
        site: save.site,
        bot: save.bot,
        result,
      },
    }),
  );
}

/** Forgets a connection's saves, as disconnecting forgets its catalog. */
export async function forgetConnectionSaves(
  deps: ProviderSyncDeps,
  userId: string,
  connectionId: string,
): Promise<void> {
  const saves = await listSaveRows(deps, userId);
  await deleteProviderRows(
    deps,
    userId,
    saves
      .filter((save) => save.connectionId === connectionId)
      .map((save) => saveKind(save.requestId)),
  );
}

export type ProviderSaveStart = {
  connectionId: string;
  bot: string;
  site: string;
  title: string;
  fields: ProviderSaveField[];
  otp?: string;
};

/** Statuses a provider answers when it kept nothing of the request. */
const REFUSALS = new Set([400, 403, 404, 409, 429]);

function refusal(error: CredentialProviderError): Error {
  if (error.status === 404)
    return new ProviderSaveRefusedError("BAD_REQUEST", "This provider doesn't save logins.");
  if (error.status === 429)
    return new ProviderSaveRefusedError(
      "TOO_MANY_REQUESTS",
      "Too many saves are waiting. Approve or reject them first.",
    );
  if (error.status && REFUSALS.has(error.status))
    return new ProviderSaveRefusedError("BAD_REQUEST", "The provider didn't take this login.");
  return new ProviderUnreachableError(error.reason);
}

/**
 * Sends one save. The row is written first, so a save whose answer was lost is still followed;
 * the values go only into the sealed request.
 */
export async function startProviderSave(
  deps: ProviderSyncDeps,
  owner: SaveOwner,
  start: ProviderSaveStart,
): Promise<StoredSave> {
  const connection = (await allowedConnections(deps, owner.userId)).find(
    (entry) => entry.id === start.connectionId,
  );
  const pairing = connection && pairingOf(owner.userId, connection);
  if (!connection || !pairing)
    throw new ProviderSaveRefusedError("NOT_FOUND", "Pair this provider first.");
  if (
    start.bot !== ANY_LOGIN_BOT &&
    !(await strictLoginBotAttested(deps, { ...owner, botId: start.bot }))
  )
    throw new ProviderSaveRefusedError("BAD_REQUEST", "Pick one of your login bots.");
  const request = {
    bot: start.bot,
    fields: providerSaveFields(start.fields),
    origin: start.site,
    ...(start.otp?.trim() ? { otp: providerSaveOtp(start.otp, start.title) } : {}),
    title: start.title,
  };
  const now = Date.now();
  const saves = await listSaveRows(deps, owner.userId);
  const waiting = saves.filter((save) => save.state === "pending" && now <= expiryOf(save));
  if (waiting.length >= PENDING_MAX)
    throw new ProviderSaveRefusedError(
      "TOO_MANY_REQUESTS",
      "Too many saves are waiting. Approve or reject them first.",
    );
  if (saves.filter((save) => now - Date.parse(save.createdAt) < ENDED_KEPT_MS).length >= HOURLY_MAX)
    throw new ProviderSaveRefusedError("TOO_MANY_REQUESTS", "Too many saves this hour. Try later.");
  const vault = await vaultFields(deps.prisma, owner);
  let save: StoredSave = {
    v: 1,
    requestId: randomBytes(16).toString("base64url"),
    connectionId: connection.id,
    keyId: keyIdOf(connection),
    spaceId: owner.spaceId,
    ...(owner.vault ? { vault: owner.vault } : {}),
    vaultSpaceId: vault.spaceId,
    title: start.title,
    site: start.site,
    bot: start.bot,
    state: "pending",
    code: null,
    expiresAt: null,
    checkedAt: new Date(now).toISOString(),
    createdAt: new Date(now).toISOString(),
  };
  await writeSave(deps, owner.userId, save);
  let status: ProviderSaveStatus;
  try {
    status = await requestProviderSave(pairing, save.requestId, request);
  } catch (error) {
    if (!(error instanceof CredentialProviderError)) throw error;
    if (error.status && REFUSALS.has(error.status))
      await deleteProviderRows(deps, owner.userId, [saveKind(save.requestId)]);
    // The provider may hold it though its answer was lost, so it is recorded and followed.
    else await saveEvent(owner.userId, save, "credential.created", "requested");
    throw refusal(error);
  }
  // A provider may answer with how it already ended, such as one that approves on arrival.
  save = await withStatus(deps, owner.userId, save, connection, status);
  await writeSave(deps, owner.userId, save);
  await saveEvent(owner.userId, save, "credential.created", "requested");
  if (save.state !== "pending") await announceEnd(deps, owner.userId, save);
  return save;
}

const ended = (save: StoredSave, state: ProviderSaveState, extra: Partial<StoredSave> = {}) => ({
  ...save,
  ...extra,
  state,
  endedAt: new Date().toISOString(),
});

/** Reads the catalog now, so the saved item becomes a vault login at once, and names that login. */
async function loginForSaved(
  deps: ProviderSyncDeps,
  userId: string,
  save: StoredSave,
  connection: StoredConnection,
  itemId: string,
): Promise<string | undefined> {
  const scope = { userId, spaceId: save.spaceId, vault: save.vault };
  await bestEffort(
    "read catalog after provider save",
    fetchProviderCatalog(deps, scope, connection).then(() => mirrorProviderLogins(deps, scope)),
  );
  return providerLoginForItem(deps, scope, { connectionId: connection.id, itemId });
}

/** The save as the provider's status says it stands; a saved one gets its vault login. */
async function withStatus(
  deps: ProviderSyncDeps,
  userId: string,
  save: StoredSave,
  connection: StoredConnection,
  status: ProviderSaveStatus,
): Promise<StoredSave> {
  const known = { ...save, code: status.saveId };
  if (status.state === "pending") {
    // A request's expiry is set once: one still said to wait past it ends, so it can't wait forever.
    if (save.expiresAt && Date.now() > Date.parse(save.expiresAt)) return ended(known, "expired");
    return { ...known, expiresAt: save.expiresAt ?? new Date(status.expiresAt).toISOString() };
  }
  if (status.state !== "saved") return ended(known, status.state);
  const login = await loginForSaved(deps, userId, save, connection, status.itemId);
  return ended(known, "saved", login ? { login } : {});
}

async function announceEnd(deps: ProviderSyncDeps, userId: string, save: StoredSave) {
  await saveEvent(userId, save, "credential.changed", save.state);
  await deps.events?.publishSpaceChange?.(vaultChangesScope(userId), "vault");
}

async function nextState(
  deps: ProviderSyncDeps,
  userId: string,
  save: StoredSave,
  signal?: AbortSignal,
): Promise<StoredSave> {
  const connection = await loadConnection(deps, userId, save.connectionId);
  const pairing = connection && pairingOf(userId, connection);
  // One unpaired, paired again or no longer allowed by the deployment is not asked again.
  if (
    !connection ||
    !pairing ||
    keyIdOf(connection) !== save.keyId ||
    !credentialProviderOriginsFor(userId).includes(connection.origin)
  )
    return ended(save, "expired");
  const checked = { ...save, checkedAt: new Date().toISOString() };
  try {
    const status = await providerSaveStatus(pairing, save.requestId, { signal });
    return await withStatus(deps, userId, checked, connection, status);
  } catch (error) {
    if (!(error instanceof CredentialProviderError)) throw error;
    // Past its expiry the provider holds it no longer, whether it answers or not; one that no
    // longer knows the request ends it also when no expiry ever arrived.
    const late = Date.now() > expiryOf(save);
    const forgotten = !save.expiresAt && error.status !== undefined && REFUSALS.has(error.status);
    return late || forgotten ? ended(save, "expired") : checked;
  }
}

/** Asks the provider about a pending save, one asker at a time, and records how it stands. */
function settle(
  deps: ProviderSyncDeps,
  userId: string,
  requestId: string,
  signal?: AbortSignal,
): Promise<StoredSave | undefined> {
  return withLease(
    deps.prisma,
    `${SAVE_PREFIX}${userId}:${requestId}`,
    { ttlMs: 30_000 },
    async (lease) => {
      const save = await readProviderRow(deps, userId, saveKind(requestId), StoredSave);
      if (save?.state !== "pending") return save;
      const next = await nextState(deps, userId, save, signal);
      // Only while the lease holds, so a check that outlived it can't undo a later one's answer.
      await writeSave(deps, userId, next, lease);
      if (next.state !== "pending") await announceEnd(deps, userId, next);
      return next;
    },
  ).catch((error: unknown) => {
    // Another request is asking; what it records is read next time.
    if (error instanceof LeaseHeldError)
      return readProviderRow(deps, userId, saveKind(requestId), StoredSave);
    throw error;
  });
}

/** A save as it stands, asking the provider when it was last asked long enough ago. */
export async function providerSaveNow(
  deps: ProviderSyncDeps,
  userId: string,
  requestId: string,
  signal?: AbortSignal,
): Promise<StoredSave> {
  const save = await readProviderRow(deps, userId, saveKind(requestId), StoredSave);
  if (!save) throw new ProviderSaveRefusedError("NOT_FOUND", "Save not found");
  if (save.state !== "pending" || Date.now() - Date.parse(save.checkedAt) < CHECK_EVERY_MS)
    return save;
  return (await settle(deps, userId, requestId, signal)) ?? save;
}

/**
 * The saves of this vault: pending ones, and ended ones for an hour. Pending ones are asked about
 * within a short wait; ended ones past the hour are forgotten.
 */
export async function listProviderSaves(
  deps: ProviderSyncDeps,
  owner: SaveOwner,
): Promise<StoredSave[]> {
  const saves = await listSaveRows(deps, owner.userId);
  const now = Date.now();
  const old = saves.filter(
    (save) => save.endedAt && now - Date.parse(save.endedAt) >= ENDED_KEPT_MS,
  );
  if (old.length)
    await deleteProviderRows(
      deps,
      owner.userId,
      old.map((save) => saveKind(save.requestId)),
    );
  const vault = await vaultFields(deps.prisma, owner);
  const signal = deadlineSignal(WAIT_MS);
  return Promise.all(
    saves
      .filter((save) => !old.includes(save) && save.vaultSpaceId === vault.spaceId)
      .map((save) =>
        providerSaveNow(deps, owner.userId, save.requestId, signal).catch((error: unknown) => {
          if (signal.aborted) return save;
          throw error;
        }),
      ),
  );
}
