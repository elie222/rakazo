import { isDeepStrictEqual } from "node:util";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { ExternalLoginReference, ProviderCatalogItem } from "@rakazo/contracts";
import { encodeExternalLoginReference, parseExternalLoginReference } from "@rakazo/contracts";
import { deadlineSignal, mapConcurrent, retry, withAbort } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { LeaseHeldError, recordSecurityEvent, vaultChangesScope, withLease } from "@rakazo/db";
import { bestEffort, getLogger, warnExpectedFailure } from "@rakazo/logging";
import type { BotSecretScope } from "../secrets/vault/vault-access.js";
import {
  SecretAlreadySavedError,
  VAULT_UNLOCK_CONCURRENCY,
  VaultItemRefusedError,
  vaultFields,
  vaultRow,
} from "../secrets/vault/vault-access.js";
import { forgetBotSecret, newVaultItemName } from "../secrets/vault/vault-items.js";
import { storeBotSecret } from "../secrets/vault/vault-save.js";
import { openVaultValue } from "../secrets/vault/vault-values.js";
import type { StoredCatalog, StoredConnection } from "./credential-provider-store.js";
import {
  connectionKey,
  listConnections,
  loadCatalog,
  saveCatalog,
  saveCatalogFailure,
} from "./credential-provider-store.js";
import {
  CredentialProviderError,
  callCredentialProvider,
  credentialProviderOriginsFor,
  ProviderUnreachableError,
} from "./external-credentials.js";
import { parseProviderCatalog, strictLoginBotAttested } from "./external-login-use.js";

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
): Promise<StoredCatalog> {
  const id = `${scope.userId}:${connection.id}`;
  const running = reading.get(id);
  if (running) return running;
  const started = Date.now();
  const read = retry(
    () =>
      withLease(deps.prisma, `credential-provider-catalog:${id}`, { ttlMs: LEASE_TTL_MS }, () =>
        readCatalog(deps, scope, connection, started),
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
      throw error;
    })
    .finally(() => reading.delete(id));
  reading.set(id, read);
  return read;
}

async function readCatalog(
  deps: ProviderSyncDeps,
  scope: { userId: string; spaceId: string },
  connection: StoredConnection,
  started: number,
): Promise<StoredCatalog> {
  // Another process read it while this one waited for the lease.
  const saved = await loadCatalog(deps, scope.userId, connection.id);
  if (saved?.syncedAt && Date.parse(saved.syncedAt) >= started) return saved;
  const key = connectionKey(connection);
  if (!key) throw new CredentialProviderError("not_allowed");
  let items: ProviderCatalogItem[];
  try {
    const opened = await callCredentialProvider(
      { connectionId: connection.id, userId: scope.userId, origin: connection.origin, key },
      { method: "GET", path: "/v1/catalog", payload: { kind: "catalog", itemId: "", origin: "" } },
    );
    items = parseProviderCatalog(opened);
  } catch (error) {
    // Saved for every process, so a provider that is down is not asked again on each read.
    await bestEffort("save failed provider read", saveCatalogFailure(deps, scope, connection.id));
    throw new ProviderUnreachableError(
      error instanceof CredentialProviderError ? error.reason : "invalid",
    );
  }
  const catalog = await saveCatalog(deps, scope, connection.id, items);
  await vaultChanged(deps, scope.userId);
  return catalog;
}

/**
 * Before the vault `scope` reads is listed: each paired provider's list is read again when stale
 * (waiting at most PROVIDER_CATALOG_WAIT_MS), then mirrored into that vault. A provider that fails
 * or is late leaves the saved list in use. For a bot's own list (`botId`), a provider is asked
 * only when this bot is a strict login bot, the only kind its logins fill on.
 */
export async function refreshProviderLogins(
  deps: ProviderSyncDeps,
  scope: { userId: string; spaceId: string; vault?: BotSecretScope["vault"] },
  options: { botId?: string } = {},
): Promise<void> {
  const origins = credentialProviderOriginsFor(scope.userId);
  if (!origins.length) return;
  const owner = { userId: scope.userId, spaceId: scope.spaceId, vault: scope.vault };
  // Read once, and only when a provider is stale.
  let loginBot: Promise<boolean> | undefined;
  const isLoginBot = (botId: string) => {
    loginBot ??= strictLoginBotAttested(deps, { ...owner, botId });
    return loginBot;
  };
  for (const connection of await listConnections(deps, scope.userId)) {
    if (!connectionKey(connection) || !origins.includes(connection.origin)) continue;
    let catalog = await loadCatalog(deps, scope.userId, connection.id);
    // Asked again once the last try, answered or not, is old enough.
    const stale = !catalog || Date.now() - Date.parse(catalog.triedAt) >= PROVIDER_CATALOG_FRESH_MS;
    const asks = stale && (!options.botId || (await isLoginBot(options.botId)));
    if (asks) {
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
            read.then((late) => mirrorProviderLogins(deps, owner, connection.id, late.items)),
          );
      }
    }
    if (catalog?.syncedAt) await mirrorProviderLogins(deps, owner, connection.id, catalog.items);
  }
}

/** An HTTPS item's sites, as origins, in the item's order. */
export function itemHttpsSites(urls: readonly string[]): string[] {
  const sites = urls.flatMap((url) => {
    if (!URL.canParse(url)) return [];
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? [parsed.origin] : [];
  });
  return [...new Set(sites)];
}

type MirroredLogin = { name: string; origin: string; reference: ExternalLoginReference };

/**
 * Makes the vault hold a login for every item: a new one for an item no login points at (named
 * from its title, filling at its first HTTPS site, marked `auto`), and each
 * login's fields and code as the provider lists them. A login the app made goes with its item;
 * one a person made keeps its name, site and note, and stays when the item goes, where
 * its fills fail closed. One mirror per vault at a time, so two never add the same item twice.
 */
export async function mirrorProviderLogins(
  deps: ProviderSyncDeps,
  scope: { userId: string; spaceId: string; vault?: BotSecretScope["vault"] },
  connectionId: string,
  items: readonly ProviderCatalogItem[],
): Promise<void> {
  const owner: BotSecretScope = {
    userId: scope.userId,
    spaceId: scope.spaceId,
    vault: scope.vault,
  };
  const vault = await vaultFields(deps.prisma, owner);
  const changed = await retry(
    () =>
      withLease(
        deps.prisma,
        `credential-provider-mirror:${vault.userId}:${vault.spaceId ?? "account"}`,
        { ttlMs: LEASE_TTL_MS },
        () => mirror(deps, owner, connectionId, items),
      ),
    { ...LEASE_TRIES, retryable: isLeaseHeld },
  );
  if (changed) await vaultChanged(deps, scope.userId);
}

/** Whether any login was added, changed or removed. */
async function mirror(
  deps: ProviderSyncDeps,
  scope: BotSecretScope,
  connectionId: string,
  items: readonly ProviderCatalogItem[],
): Promise<boolean> {
  const offered = new Map(items.map((item) => [item.id, item]));
  const covered = new Set<string>();
  let changed = false;
  const event = (
    type: "credential.created" | "credential.changed" | "credential.deleted",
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
  for (const login of await providerLoginsIn(deps, scope, connectionId)) {
    const item = offered.get(login.reference.item);
    const auto = login.reference.auto === true;
    // A login the app made goes with its item, or when the item no longer lists its site.
    if (auto && (!item || !itemHttpsSites(item.urls).includes(login.origin))) {
      if ((await forgetBotSecret(deps.prisma, scope, login.name)).removed)
        await event("credential.deleted", login.name);
      continue;
    }
    if (!item) continue;
    covered.add(item.id);
    const { code: _code, ...rest } = login.reference;
    const wanted: ExternalLoginReference = {
      ...rest,
      fields: item.fields,
      ...(item.code && { code: true }),
    };
    if (isDeepStrictEqual(wanted, login.reference)) continue;
    if (await save(deps, scope, login.name, login.origin, wanted, false))
      await event("credential.changed", login.name);
  }
  for (const item of items) {
    const site = itemHttpsSites(item.urls)[0];
    if (covered.has(item.id) || !site) continue;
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
    if (await save(deps, scope, name, site, reference, true, title))
      await event("credential.created", name);
  }
  return changed;
}

/** Saves one login; a refusal (a full vault, a name taken meanwhile) skips it until next time. */
async function save(
  deps: ProviderSyncDeps,
  scope: BotSecretScope,
  name: string,
  origin: string,
  reference: ExternalLoginReference,
  createOnly: boolean,
  title?: string,
): Promise<boolean> {
  try {
    await storeBotSecret({
      prisma: deps.prisma,
      secretStore: deps.secretStore,
      scope,
      destination: { name, origin, auth: { type: "login" } },
      plaintext: encodeExternalLoginReference(reference),
      title,
      createOnly,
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

/** The vault's logins that point at this connection's items, as saved. */
async function providerLoginsIn(
  deps: ProviderSyncDeps,
  scope: BotSecretScope,
  connectionId: string,
): Promise<MirroredLogin[]> {
  const rows = await deps.prisma.vaultCredential.findMany({
    where: await vaultFields(deps.prisma, scope),
    select: { ...vaultRow, name: true, origin: true, auth: true },
  });
  const logins = rows.filter((row) => (row.auth as { type?: unknown } | null)?.type === "login");
  const read = await mapConcurrent(logins, VAULT_UNLOCK_CONCURRENCY, async (row) => {
    let plaintext: string;
    try {
      plaintext = await openVaultValue(deps.prisma, deps.secretStore, row);
    } catch (error) {
      // Left as it is: a login that can't be read now is neither updated nor replaced.
      getLogger().warn("vault item could not be read for the provider mirror", {
        itemId: row.id,
        error,
      });
      return [];
    }
    const reference = parseExternalLoginReference(plaintext);
    return reference?.connection === connectionId
      ? [{ name: row.name, origin: row.origin, reference }]
      : [];
  });
  return read.flat();
}
