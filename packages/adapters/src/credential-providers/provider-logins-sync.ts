import { isDeepStrictEqual } from "node:util";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { ExternalLoginReference, ProviderGrant } from "@rakazo/contracts";
import {
  BotSecretAuth,
  encodeExternalLoginReference,
  itemHttpsSites,
  parseExternalLoginReference,
} from "@rakazo/contracts";
import { ClientError, deadlineSignal, mapConcurrent, retry, withAbort } from "@rakazo/core";
import type { HeldLease, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  assertLeaseHeld,
  LeaseHeldError,
  recordSecurityEvent,
  settingsTarget,
  vaultChangesScope,
  withLease,
} from "@rakazo/db";
import { bestEffort, getLogger, warnExpectedFailure } from "@rakazo/logging";
import type { BotSecretScope } from "../secrets/vault/vault-access.js";
import {
  lockVault,
  SecretAlreadySavedError,
  VAULT_UNLOCK_CONCURRENCY,
  VaultItemRefusedError,
  vaultFields,
  vaultRow,
} from "../secrets/vault/vault-access.js";
import { newVaultItemName } from "../secrets/vault/vault-items.js";
import { storeBotSecret } from "../secrets/vault/vault-save.js";
import { openVaultValue } from "../secrets/vault/vault-values.js";
import type {
  ProviderLease,
  StoredCatalog,
  StoredConnection,
} from "./credential-provider-store.js";
import {
  credentialProviderAuth,
  listConnections,
  loadCatalog,
  loadConnection,
  loadMirrorMark,
  saveCatalog,
  saveCatalogFailure,
  saveMirrorMark,
} from "./credential-provider-store.js";
import {
  CredentialProviderError,
  callCredentialProvider,
  credentialProviderOriginsFor,
  ProviderUnreachableError,
} from "./external-credentials.js";
import { parseProviderCatalog } from "./external-login-use.js";

/**
 * Keeps provider logins in step with what each paired provider offers, so a new item can fill
 * without anyone saving it here first: the provider's own policy decides what may be used, and
 * every fill still needs a strict login bot. Reads bring the vault up to
 * date: the provider is asked again only when its saved list is stale, since each answer costs it
 * a full read of its database, and never on a timer.
 */

/** How long a provider's saved item list counts as current. */
export const PROVIDER_CATALOG_FRESH_MS = 10 * 60_000;
/** How long a read waits for the provider; the read then finishes and mirrors on its own. */
export const PROVIDER_CATALOG_WAIT_MS = 3_000;
const LEASE_TTL_MS = 30_000;
const LEASE_TRIES = { attempts: 10, delayMs: 300 };

export type ProviderSyncDeps = {
  prisma: PrismaClient;
  secretStore: SecretStore;
  events?: Pick<ThreadEvents, "publishSpaceChange">;
};

/** Reads this process has under way, which another caller joins instead of asking again. */
const reading = new Map<string, Promise<StoredCatalog>>();

/** Tells the person's open vault and provider screens to read again. */
const vaultChanged = (deps: ProviderSyncDeps, userId: string) =>
  deps.events?.publishSpaceChange?.(vaultChangesScope(userId), "vault");

const isLeaseHeld = (error: unknown) => error instanceof LeaseHeldError;

/**
 * Reads the provider's items and saves them, one read per connection at a time: a caller in this
 * process joins the read under way, and one in another process waits for its lease, then takes
 * what that read saved instead of asking again.
 */
export function fetchProviderCatalog(
  deps: ProviderSyncDeps,
  scope: { userId: string; spaceId: string },
  connection: StoredConnection,
  grant?: ProviderGrant,
): Promise<StoredCatalog> {
  const id = `${scope.userId}:${connection.id}`;
  const running = reading.get(id);
  if (running) {
    if (!grant) return running;
    // A grant needs its own request after the read has released the catalog lease.
    return bestEffort("finish the provider refresh before sharing", running).then(() =>
      fetchProviderCatalog(deps, scope, connection, grant),
    );
  }
  const started = Date.now();
  const read = retry(
    () =>
      withLease(
        deps.prisma,
        `credential-provider-catalog:${id}`,
        { ttlMs: LEASE_TTL_MS },
        (lease) => readCatalog(deps, scope, connection, started, lease, grant),
      ),
    { ...LEASE_TRIES, retryable: isLeaseHeld },
  )
    .catch((error: unknown) => {
      const message = "credential provider catalog failed";
      // Value-free: the provider's answer is never logged.
      if (error instanceof ProviderUnreachableError)
        warnExpectedFailure(message, error, { connectionId: connection.id, reason: error.reason });
      else
        getLogger().warn(message, {
          connectionId: connection.id,
          reason: isLeaseHeld(error) ? "busy" : "unknown",
        });
      if (isLeaseHeld(error))
        throw new ClientError("CONFLICT", "The provider is refreshing. Try again shortly.");
      throw error;
    })
    .finally(() => reading.delete(id));
  reading.set(id, read);
  return read;
}

function selectedGrant(sharing: StoredCatalog["sharing"]): ProviderGrant | undefined {
  if (sharing && "selected" in sharing)
    return { collectionId: sharing.selected.id, bots: sharing.bots };
  return undefined;
}

async function readCatalog(
  deps: ProviderSyncDeps,
  scope: { userId: string; spaceId: string },
  connection: StoredConnection,
  started: number,
  lease: HeldLease,
  grant?: ProviderGrant,
): Promise<StoredCatalog> {
  // Another process read it while this one waited for the lease.
  const saved = await loadCatalog(deps, scope.userId, connection);
  if (grant) {
    const current = await loadConnection(deps, scope.userId, connection.id);
    if (!current || current.key !== connection.key || current.revokedAt)
      throw new ClientError("CONFLICT", "The pairing changed. Refresh items.");
    if (saved && isDeepStrictEqual(selectedGrant(saved.sharing), grant)) return saved;
    const sharing = saved?.sharing;
    if (
      !sharing ||
      !("choices" in sharing) ||
      !sharing.choices.some((choice) => choice.id === grant.collectionId)
    )
      throw new ClientError("BAD_REQUEST", "Refresh items and choose an available collection.");
  } else if (saved?.syncedAt && Date.parse(saved.syncedAt) >= started) return saved;
  const auth = credentialProviderAuth(connection);
  if (!auth) throw new CredentialProviderError("not_allowed");
  let listed: ReturnType<typeof parseProviderCatalog>;
  try {
    if (auth.provider) {
      const items = await auth.provider.catalog(auth.access, saved?.items ?? [], lease.signal);
      listed = { items, saves: false };
    } else {
      const { key } = auth;
      const opened = await callCredentialProvider(
        { connectionId: connection.id, userId: scope.userId, origin: connection.origin, key },
        {
          ...(grant
            ? {
                method: "POST" as const,
                path: "/v1/collection" as const,
                body: JSON.stringify(grant),
              }
            : { method: "GET" as const, path: "/v1/catalog" as const }),
          payload: { kind: "catalog", itemId: "", origin: "" },
        },
        { signal: lease.signal },
      );
      listed = parseProviderCatalog(opened);
      // Only an explicit grant can turn discovery into a selection. A refresh
      // must not adopt a broader selection after a failed or unanswered POST.
      if (
        (saved?.sharing && !listed.sharing) ||
        !isDeepStrictEqual(selectedGrant(listed.sharing), grant ?? selectedGrant(saved?.sharing))
      )
        throw new CredentialProviderError("invalid");
    }
  } catch (error) {
    // Saved for every process, so a provider that is down is not asked again on each read.
    await bestEffort(
      "save failed provider read",
      saveCatalogFailure(deps, scope, connection, lease),
    );
    if (error instanceof CredentialProviderError && error.reason === "too_large")
      throw new ClientError(
        "UNPROCESSABLE_CONTENT",
        "The provider list is too large. Share a smaller collection.",
      );
    if (grant)
      throw new ClientError(
        "UNPROCESSABLE_CONTENT",
        "Retry sharing with the same collection and bots.",
      );
    if (connection.access && !saved) await vaultChanged(deps, scope.userId);
    throw new ProviderUnreachableError(
      error instanceof CredentialProviderError ? error.reason : "invalid",
      Boolean(connection.access),
    );
  }
  const catalog = await saveCatalog(
    deps,
    scope,
    connection,
    listed.items,
    lease,
    listed.saves,
    listed.sharing,
  );
  await vaultChanged(deps, scope.userId);
  return catalog;
}

/**
 * Before the vault `scope` reads is listed: each paired provider's list is read again when stale
 * (all at once, waiting at most PROVIDER_CATALOG_WAIT_MS), then the vault is mirrored if what it
 * mirrors changed. A provider that fails or is late leaves the saved list in use.
 */
export async function refreshProviderLogins(
  deps: ProviderSyncDeps,
  scope: { userId: string; spaceId: string; vault?: BotSecretScope["vault"] },
): Promise<void> {
  const origins = credentialProviderOriginsFor(scope.userId);
  if (!origins.length) return;
  const owner = { userId: scope.userId, spaceId: scope.spaceId, vault: scope.vault };
  const connections = await listConnections(deps, scope.userId);
  const catalogs = new Map<string, StoredCatalog>();
  await Promise.all(
    connections.filter(mirrored(origins)).map(async (connection) => {
      let catalog = await loadCatalog(deps, scope.userId, connection);
      // Asked again once the last try, answered or not, is old enough.
      const stale =
        !catalog || Date.now() - Date.parse(catalog.triedAt) >= PROVIDER_CATALOG_FRESH_MS;
      if (stale) {
        const read = fetchProviderCatalog(deps, owner, connection);
        const deadline = deadlineSignal(PROVIDER_CATALOG_WAIT_MS);
        try {
          catalog = await withAbort(read, deadline);
        } catch (error) {
          // A failed read was logged and the saved list stands. A late one mirrors once it is done.
          if (!deadline.aborted) getLogger().info("credential provider list kept", { error });
          else
            void bestEffort(
              "mirror late provider list",
              read.then(() => mirrorProviderLogins(deps, owner)),
            );
        }
      }
      if (catalog) catalogs.set(connection.id, catalog);
    }),
  );
  await mirrorVault(deps, owner, origins, connections, catalogs);
}

/** The connections whose saved lists are mirrored: paired, and allowed for the person now. */
const mirrored = (origins: readonly string[]) => (connection: StoredConnection) =>
  Boolean(credentialProviderAuth(connection)) && origins.includes(connection.origin);

/**
 * Brings the vault `scope` reads up to date with every saved provider list. Reads only the saved
 * lists: refreshProviderLogins is what asks the providers.
 */
export async function mirrorProviderLogins(
  deps: ProviderSyncDeps,
  scope: { userId: string; spaceId: string; vault?: BotSecretScope["vault"] },
): Promise<void> {
  const origins = credentialProviderOriginsFor(scope.userId);
  const { connections, catalogs } = await loadMirrored(deps, scope.userId, origins);
  await mirrorVault(deps, scope, origins, connections, catalogs);
}

/** The person's connections, with the saved list of each one that is mirrored. */
async function loadMirrored(deps: ProviderSyncDeps, userId: string, origins: readonly string[]) {
  const connections = await listConnections(deps, userId);
  const catalogs = new Map<string, StoredCatalog>();
  for (const connection of connections.filter(mirrored(origins))) {
    const catalog = await loadCatalog(deps, userId, connection);
    if (catalog) catalogs.set(connection.id, catalog);
  }
  return { connections, catalogs };
}

/** The lists a vault mirrors, and the mark that names them (see mirrorVault). */
function mirrorPlan(
  origins: readonly string[],
  connections: StoredConnection[],
  catalogs: Map<string, StoredCatalog>,
) {
  const lists = new Map<string, StoredCatalog>();
  for (const connection of connections.filter(mirrored(origins))) {
    const catalog = catalogs.get(connection.id);
    if (catalog?.syncedAt) lists.set(connection.id, catalog);
  }
  const mark = JSON.stringify(
    connections
      .map(({ id }) => {
        const catalog = lists.get(id);
        const syncedAt = catalog?.syncedAt ?? null;
        // A grant can land in the same millisecond as the discovery it replaces.
        const grant = selectedGrant(catalog?.sharing);
        return grant ? [id, syncedAt, grant] : [id, syncedAt];
      })
      .sort(),
  );
  return { known: new Set(connections.map((connection) => connection.id)), lists, mark };
}

/**
 * Mirrors the vault only when what it mirrors changed since it was last mirrored: a connection
 * added or removed, or a list saved again. The mark that says so is kept per vault with the other
 * provider state (see loadMirrorMark), so a vault read in step decrypts none of its logins. One
 * mirror per vault at a time, so two never add the same item twice, and each reads the lists again
 * once it has the vault, so one that waited never applies lists older than those applied before it.
 * Each write lands only while the mirror still holds its lease, so one that lost it writes no more.
 * A mirror that read a connection just before it was disconnected may add its logins back; its
 * mark still names that connection, so the vault's next read removes them.
 */
async function mirrorVault(
  deps: ProviderSyncDeps,
  scope: { userId: string; spaceId: string; vault?: BotSecretScope["vault"] },
  origins: readonly string[],
  connections: StoredConnection[],
  catalogs: Map<string, StoredCatalog>,
): Promise<void> {
  // Resolved once, so the lease, the mark and every login it reads and writes are of one vault even
  // when the Space switches vaults meanwhile.
  const owner: BotSecretScope = {
    userId: scope.userId,
    spaceId: scope.spaceId,
    vault: await settingsTarget(deps.prisma, scope, "credentials", scope.vault),
  };
  const vault = await vaultFields(deps.prisma, owner);
  const marked = await loadMirrorMark(deps, vault.userId, vault.spaceId);
  if (
    marked === mirrorPlan(origins, connections, catalogs).mark ||
    (marked === undefined && !connections.length)
  )
    return;
  const changed = await retry(
    () =>
      withLease(
        deps.prisma,
        `credential-provider-mirror:${vault.userId}:${vault.spaceId ?? "account"}`,
        { ttlMs: LEASE_TTL_MS },
        async (lease) => {
          const current = await loadMirrored(deps, scope.userId, origins);
          const { known, lists, mark } = mirrorPlan(origins, current.connections, current.catalogs);
          // Another mirror may have brought it up to date while this one waited.
          if ((await loadMirrorMark(deps, vault.userId, vault.spaceId)) === mark) return false;
          const result = await mirror(deps, owner, known, lists, lease);
          await saveMirrorMark(deps, owner, vault.spaceId, mark, lease);
          return result;
        },
      ),
    { ...LEASE_TRIES, retryable: isLeaseHeld },
  );
  if (changed) await vaultChanged(deps, scope.userId);
}

const providerLoginFields = {
  ...vaultRow,
  name: true,
  origin: true,
  auth: true,
  providerBotIds: true,
} as const;

const restrictedBots = (sharing: StoredCatalog["sharing"]) =>
  sharing && "selected" in sharing ? (sharing.bots === "any" ? ["*"] : sharing.bots) : undefined;

type ProviderLoginRow = {
  providerBotIds: string[];
  id: string;
  ciphertext: string;
  name: string;
  origin: string;
  reference: ExternalLoginReference;
};

/**
 * Makes the vault hold a login for every item of every list in `lists`: a new one for an item no
 * login points at (named from its title, filling at its first HTTPS site, marked `auto`), and each
 * login's fields and code as the provider lists them. A login the app made goes with its item, or
 * with its connection once that is gone; one a person made keeps its name, site and note, and stays
 * when the item goes, where its fills fail closed. Logins of a connection that is still there but
 * not mirrored now (unpaired, or no longer allowed) are left as they are. Returns whether any
 * login was added, changed or removed.
 */
async function mirror(
  deps: ProviderSyncDeps,
  scope: BotSecretScope,
  known: ReadonlySet<string>,
  lists: ReadonlyMap<string, StoredCatalog>,
  lease: ProviderLease,
): Promise<boolean> {
  const covered = new Set<string>();
  const itemKey = (connection: string, item: string) => `${connection}\n${item}`;
  let changed = false;
  const event = (
    type: "credential.created" | "credential.changed" | "credential.deleted",
    connectionId: string,
    name: string,
  ) => {
    changed = true;
    return recordSecurityEvent({
      type,
      userId: scope.userId,
      spaceId: scope.spaceId,
      metadata: {
        procedure: "credentialProviders.mirror",
        kind: "credential_provider_login",
        connectionId,
        name,
      },
    });
  };
  for (const login of await providerLoginsIn(deps, scope)) {
    const { connection } = login.reference;
    const catalog = lists.get(connection);
    if (!catalog && known.has(connection)) continue;
    const item =
      catalog?.sharing && scope.vault !== "account"
        ? undefined
        : catalog?.items.find((entry) => entry.id === login.reference.item);
    const obsolete =
      login.reference.auto && (!item || !itemHttpsSites(item.urls).includes(login.origin));
    if (obsolete && (await forgetMirroredLogin(deps.prisma, scope, login, lease))) {
      await event("credential.deleted", connection, login.name);
      continue;
    }
    // A grant also limits retained logins absent from the new collection. Restrict the
    // stable row id independently of the value so a concurrent edit cannot defer it.
    const providerBotIds = restrictedBots(catalog?.sharing);
    let restricted = false;
    if (providerBotIds && !isDeepStrictEqual(providerBotIds, login.providerBotIds)) {
      const { count } = await deps.prisma.$transaction(async (tx) => {
        await assertLeaseHeld(tx, lease);
        await lockVault(tx, scope);
        return tx.vaultCredential.updateMany({
          where: { id: login.id, ...(await vaultFields(tx, scope)) },
          data: { providerBotIds },
        });
      });
      restricted = count > 0;
    }
    let updated = false;
    if (item && !obsolete) {
      covered.add(itemKey(connection, item.id));
      const { code: _code, ...rest } = login.reference;
      const wanted: ExternalLoginReference = {
        ...rest,
        fields: item.fields,
        ...(item.code && { code: true }),
      };
      // Only overwrite fields on the exact value read, keeping any edits made meanwhile.
      updated =
        !isDeepStrictEqual(wanted, login.reference) &&
        (await save(deps, scope, login.name, login.origin, wanted, { unchanged: login, lease }));
    }
    if (restricted || updated) await event("credential.changed", connection, login.name);
  }
  for (const [connectionId, { items, sharing }] of lists) {
    if (sharing && scope.vault !== "account") continue;
    const providerBotIds = restrictedBots(sharing);
    for (const item of items) {
      const site = itemHttpsSites(item.urls)[0];
      if (covered.has(itemKey(connectionId, item.id)) || !site) continue;
      const title = item.title.trim().slice(0, 120) || new URL(site).host.replace(/^www\./, "");
      const name = await newVaultItemName(deps.prisma, scope, title, "login");
      const reference: ExternalLoginReference = {
        v: 1,
        connection: connectionId,
        item: item.id,
        fields: item.fields,
        ...(item.code && { code: true }),
        auto: true,
      };
      if (
        await save(deps, scope, name, site, reference, {
          createOnly: true,
          title,
          lease,
          providerBotIds,
        })
      )
        await event("credential.created", connectionId, name);
    }
  }
  return changed;
}

/**
 * Removes a login the mirror read, only while it is still the row read: a login saved under the
 * same name meanwhile is not the one the mirror meant to remove.
 */
async function forgetMirroredLogin(
  prisma: PrismaClient,
  scope: BotSecretScope,
  login: { id: string; ciphertext: string },
  lease?: ProviderLease,
): Promise<boolean> {
  const { count } = await prisma.$transaction(async (tx) => {
    if (lease) await assertLeaseHeld(tx, lease);
    await lockVault(tx, scope);
    return tx.vaultCredential.deleteMany({
      where: { id: login.id, ciphertext: login.ciphertext, userId: scope.userId },
    });
  });
  return count > 0;
}

/**
 * Removes the logins the app made from a connection's items, in every vault of the person, once
 * the connection is disconnected. Logins the person saved stay, where their fills fail closed.
 */
export async function forgetConnectionLogins(
  deps: ProviderSyncDeps,
  scope: { userId: string; spaceId: string },
  connectionId: string,
): Promise<void> {
  const rows = await deps.prisma.vaultCredential.findMany({
    where: { userId: scope.userId },
    select: providerLoginFields,
  });
  for (const login of await providerLogins(deps, rows, { skipUnreadable: true }))
    if (login.reference.connection === connectionId && login.reference.auto)
      await forgetMirroredLogin(deps.prisma, scope, login);
  await vaultChanged(deps, scope.userId);
}

/**
 * Saves one login; a refusal (a full vault, a name taken or a login changed meanwhile) skips it
 * until next time.
 */
async function save(
  deps: ProviderSyncDeps,
  scope: BotSecretScope,
  name: string,
  origin: string,
  reference: ExternalLoginReference,
  options: Pick<
    Parameters<typeof storeBotSecret>[0],
    "createOnly" | "unchanged" | "title" | "lease" | "providerBotIds"
  >,
): Promise<boolean> {
  try {
    await storeBotSecret({
      prisma: deps.prisma,
      secretStore: deps.secretStore,
      scope,
      destination: { name, origin, auth: { type: "login" } },
      plaintext: encodeExternalLoginReference(reference),
      ...options,
      credentialProvider: true,
    });
    return true;
  } catch (error) {
    if (!(error instanceof VaultItemRefusedError || error instanceof SecretAlreadySavedError))
      throw error;
    getLogger().warn("provider login not mirrored", { errorName: error.name });
    return false;
  }
}

/** The vault's provider logins, as saved. */
async function providerLoginsIn(
  deps: ProviderSyncDeps,
  scope: BotSecretScope,
): Promise<ProviderLoginRow[]> {
  const rows = await deps.prisma.vaultCredential.findMany({
    where: await vaultFields(deps.prisma, scope),
    select: providerLoginFields,
  });
  return providerLogins(deps, rows);
}

async function providerLogins(
  deps: ProviderSyncDeps,
  rows: Array<{
    id: string;
    userId: string;
    spaceId: string | null;
    ciphertext: string;
    name: string;
    origin: string;
    auth: unknown;
    providerBotIds: string[];
  }>,
  { skipUnreadable = false } = {},
): Promise<ProviderLoginRow[]> {
  const logins = rows.filter((row) => BotSecretAuth.safeParse(row.auth).data?.type === "login");
  const read = await mapConcurrent(logins, VAULT_UNLOCK_CONCURRENCY, async (row) => {
    let plaintext: string;
    try {
      plaintext = await openVaultValue(deps.prisma, deps.secretStore, row);
    } catch (error) {
      // The mirror stops and tries again on the next read: it would take this login's item for one
      // without a login and add a second.
      if (!skipUnreadable) throw error;
      getLogger().warn("vault item could not be read for the provider mirror", {
        itemId: row.id,
        error,
      });
      return [];
    }
    const reference = parseExternalLoginReference(plaintext);
    return reference ? [{ ...row, reference }] : [];
  });
  return read.flat();
}
