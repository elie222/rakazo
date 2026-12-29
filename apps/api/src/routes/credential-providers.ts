import { randomBytes } from "node:crypto";
import type { StoredCatalog, StoredConnection } from "@rakazo/adapters";
import {
  accountVaultSpaces,
  canonicalProviderOrigin,
  catalogKind,
  connectionKind,
  createConnection,
  credentialProviderAuth,
  credentialProviderOriginsFor,
  deleteProviderRows,
  fetchProviderCatalog,
  findProviderLogin,
  forgetConnectionLogins,
  isSecretAlreadySaved,
  isUnreadableVaultValue,
  listConnections,
  listVaultItems,
  loadCatalog,
  loadConnection,
  mirrorProviderLogins,
  newVaultItemName,
  pairableUserId,
  providerPairingString,
  refreshProviderLogins,
  saveConnection,
  sharedCatalogKind,
  storeBotSecret,
  vaultProvider,
} from "@rakazo/adapters";
import type {
  Actor,
  CredentialProviderConnection,
  ExternalLoginReference,
  ProviderLogin,
  SettingsScope,
} from "@rakazo/contracts";
import {
  BotSecretAuth,
  CREDENTIAL_PROVIDER_LIMIT,
  encodeExternalLoginReference,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { recordSecurityEvent, runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { requireIdentityConfirmation } from "../auth/identity-confirmation.js";
import type { RouterContext } from "./context.js";

function connectionView(
  connection: StoredConnection,
  allowed: string[],
  catalog: StoredCatalog | undefined,
): CredentialProviderConnection {
  return {
    id: connection.id,
    label: connection.label,
    origin: connection.origin,
    paired: Boolean(credentialProviderAuth(connection)),
    ...(connection.access && { tokenAuth: true as const }),
    ...(connection.access && catalog?.syncedAt === null && { initialSyncFailed: true as const }),
    allowed: allowed.includes(connection.origin),
    createdAt: connection.createdAt,
    syncedAt: catalog?.syncedAt ?? null,
    items: catalog?.items ?? [],
    ...(catalog?.sharing && { sharing: catalog.sharing }),
  };
}

/** The site an item may fill: one of its own HTTPS addresses, as an origin. */
function itemSite(urls: string[], site: string): string | undefined {
  if (!URL.canParse(site)) return undefined;
  const wanted = new URL(site);
  if (wanted.protocol !== "https:") return undefined;
  return urls.some((url) => URL.canParse(url) && new URL(url).origin === wanted.origin)
    ? wanted.origin
    : undefined;
}

export function credentialProviderRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  const store = { prisma: deps.prisma, secretStore: deps.secrets, events: deps.events };
  // Reads that show provider logins mirror each provider's items first (see refreshProviderLogins).
  const refreshed = (scope: Parameters<typeof refreshProviderLogins>[1]) =>
    bestEffort("refresh provider logins", refreshProviderLogins(store, scope));
  const actorScope = (actor: Actor) => ({ userId: actor.userId, spaceId: actor.spaceId });
  const vaultScope = (actor: Actor, vault?: SettingsScope) => ({
    userId: actor.userId,
    spaceId: actor.spaceId,
    vault,
  });

  function available(actor: Actor): string[] {
    const origins = credentialProviderOriginsFor(actor.userId);
    if (!origins.length)
      throw new ClientError("NOT_FOUND", "Provider logins aren't available here.");
    return origins;
  }

  async function ownConnection(actor: Actor, connectionId: string) {
    const connection = await loadConnection(store, actor.userId, connectionId);
    if (!connection) throw new ClientError("NOT_FOUND", "Provider not found");
    return connection;
  }

  async function view(actor: Actor, connection: StoredConnection) {
    return connectionView(
      connection,
      credentialProviderOriginsFor(actor.userId),
      await loadCatalog(store, actor.userId, connection),
    );
  }

  const providerLogin = (scope: ReturnType<typeof vaultScope>, name: string) =>
    findProviderLogin(store, scope, name);

  function loginView(
    row: { name: string; title: string; note: string; origin: string; updatedAt: Date },
    reference: ExternalLoginReference,
  ): ProviderLogin {
    return {
      name: row.name,
      title: row.title ?? "",
      note: row.note ?? "",
      site: row.origin,
      connectionId: reference.connection,
      itemId: reference.item,
      fields: reference.fields,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  return {
    credentialProviders: {
      status: authed.credentialProviders.status.handler(async ({ context }) => {
        const origins = credentialProviderOriginsFor(context.actor.userId);
        await refreshed(vaultScope(context.actor));
        const connections = await listConnections(store, context.actor.userId);
        const tokenProviders = origins.flatMap((id) => {
          const provider = vaultProvider(id);
          return provider ? [{ id, label: provider.label }] : [];
        });
        return {
          // Even after the deployment turns access off, people can still remove a stored token.
          available: origins.length > 0 || connections.some((entry) => entry.access),
          origins: origins.filter((origin) => !vaultProvider(origin)),
          ...(tokenProviders.length > 0 && { tokenProviders }),
          connections: await Promise.all(
            connections.map((connection) => view(context.actor, connection)),
          ),
        };
      }),
      connect: authed.credentialProviders.connect.handler(async ({ context, input }) => {
        const { actor } = context;
        const origins = available(actor);
        const provider = "token" in input ? vaultProvider(input.origin) : undefined;
        const origin =
          "token" in input ? provider?.id : canonicalProviderOrigin(input.origin.trim());
        if (!origin || !origins.includes(origin))
          throw new ClientError("BAD_REQUEST", "This provider isn't available here.");
        let details: Pick<StoredConnection, "label" | "access">;
        if ("token" in input && provider) {
          await requireIdentityConfirmation(deps.auth, context);
          const vault = await provider.connect(input.token).catch(() => {
            throw new ClientError(
              "BAD_REQUEST",
              "Check that the service account token can read exactly one vault.",
            );
          });
          details = {
            label: vault.title ? `${provider.label} · ${vault.title}` : provider.label,
            access: { token: input.token, vaultId: vault.id },
          };
        } else {
          if (!("label" in input) || !pairableUserId(actor.userId))
            throw new ClientError("BAD_REQUEST", "This account can't pair a provider.");
          details = { label: input.label };
        }
        const connection: StoredConnection = {
          id: `c${randomBytes(12).toString("base64url")}`,
          v: 1,
          ...details,
          origin,
          createdAt: new Date().toISOString(),
        };
        await createConnection(store, actorScope(actor), connection, CREDENTIAL_PROVIDER_LIMIT);
        await recordSecurityEvent({
          type: "credential.created",
          userId: actor.userId,
          spaceId: actor.spaceId,
          metadata: {
            procedure: "credentialProviders.connect",
            kind: "credential_provider",
            connectionId: connection.id,
          },
        });
        if (connection.access) await refreshed(vaultScope(actor));
        return view(actor, connection);
      }),
      createPairing: authed.credentialProviders.createPairing.handler(
        async ({ context, input }) => {
          const { actor } = context;
          const origins = available(actor);
          await requireIdentityConfirmation(deps.auth, context);
          const connection = await ownConnection(actor, input.connectionId);
          if (connection.access || !origins.includes(connection.origin) || connection.revokedAt)
            throw new ClientError("BAD_REQUEST", "This provider isn't available here.");
          const sharing = (await loadCatalog(store, actor.userId, connection))?.sharing;
          if (sharing && "selected" in sharing)
            throw new ClientError(
              "BAD_REQUEST",
              "Disconnect before pairing a shared collection again.",
            );
          const key = randomBytes(32);
          await saveConnection(store, actorScope(actor), {
            ...connection,
            key: key.toString("base64url"),
          });
          await recordSecurityEvent({
            type: "credential.changed",
            userId: actor.userId,
            spaceId: actor.spaceId,
            metadata: {
              procedure: "credentialProviders.createPairing",
              kind: "credential_provider",
              connectionId: connection.id,
            },
          });
          // Returned once and never stored in a readable form or logged.
          return {
            pairing: providerPairingString({
              connectionId: connection.id,
              userId: actor.userId,
              key,
            }),
          };
        },
      ),
      sync: authed.credentialProviders.sync.handler(async ({ context, input }) => {
        const { actor } = context;
        const origins = available(actor);
        const connection = await ownConnection(actor, input.connectionId);
        if (!credentialProviderAuth(connection) || !origins.includes(connection.origin))
          throw new ClientError("BAD_REQUEST", "Pair this provider first.");
        if (input.grant) {
          await requireIdentityConfirmation(deps.auth, context);
          const { bots } = input.grant;
          if (bots !== "any") {
            const spaces = await runAsSystem("validate the account vault's selected bots", () =>
              accountVaultSpaces(deps.prisma, actor.userId),
            );
            const active = new Set(
              spaces.flatMap((space) =>
                space.bots.filter((bot) => !bot.archived).map((bot) => bot.id),
              ),
            );
            if (!bots.every((id) => active.has(id)))
              throw new ClientError("BAD_REQUEST", "Choose available bots.");
          }
        }
        const catalog = await fetchProviderCatalog(
          store,
          actorScope(actor),
          connection,
          input.grant,
        );
        if (input.grant)
          await recordSecurityEvent({
            type: "credential.changed",
            userId: actor.userId,
            spaceId: actor.spaceId,
            metadata: {
              procedure: "credentialProviders.sync",
              kind: "credential_provider",
              connectionId: connection.id,
            },
          });
        await mirrorProviderLogins(
          store,
          vaultScope(actor, catalog.sharing ? "account" : undefined),
        );
        return view(actor, connection);
      }),
      disconnect: authed.credentialProviders.disconnect.handler(async ({ context, input }) => {
        const { actor } = context;
        await ownConnection(actor, input.connectionId);
        await deleteProviderRows(store, actor.userId, [
          connectionKind(input.connectionId),
          catalogKind(input.connectionId),
          sharedCatalogKind(input.connectionId),
        ]);
        await forgetConnectionLogins(store, actorScope(actor), input.connectionId);
        await recordSecurityEvent({
          type: "credential.deleted",
          userId: actor.userId,
          spaceId: actor.spaceId,
          metadata: {
            procedure: "credentialProviders.disconnect",
            kind: "credential_provider",
            connectionId: input.connectionId,
          },
        });
        return { ok: true as const };
      }),
      logins: authed.credentialProviders.logins.handler(async ({ context, input }) => {
        if (
          !credentialProviderOriginsFor(context.actor.userId).length &&
          !(await listConnections(store, context.actor.userId)).some((entry) => entry.access)
        )
          return [];
        const scope = vaultScope(context.actor, input?.scope);
        await refreshed(scope);
        const logins: ProviderLogin[] = [];
        const items = await listVaultItems(deps.prisma, deps.secrets, scope, undefined, false);
        for (const item of items) {
          if (BotSecretAuth.safeParse(item.auth).data?.type !== "login") continue;
          // A value no one can open is not a provider login, as the vault's own save reads it.
          const login = await providerLogin(scope, item.name).catch((error: unknown) => {
            if (isUnreadableVaultValue(error)) return undefined;
            throw error;
          });
          if (login) logins.push(loginView(login.row, login.reference));
        }
        return logins;
      }),
      saveLogin: authed.credentialProviders.saveLogin.handler(async ({ context, input }) => {
        const { actor } = context;
        const origins = available(actor);
        const scope = vaultScope(actor, input.scope);
        const existing = input.name ? await providerLogin(scope, input.name) : undefined;
        if (input.name && !existing) throw new ClientError("NOT_FOUND", "Provider login not found");
        let reference: ExternalLoginReference;
        let site: string;
        let providerBotIds: string[] | undefined;
        if (existing) {
          reference = existing.reference;
          site = existing.row.origin;
          // A login the person renamed or noted is theirs: it stays when its item goes.
          if (
            (input.title !== undefined && input.title !== existing.row.title) ||
            (input.note !== undefined && input.note !== existing.row.note)
          ) {
            const { auto: _auto, ...mine } = reference;
            reference = mine;
          }
          // Whether the provider makes its codes follows the last sync, as each save reads it.
          const connection = await loadConnection(store, actor.userId, reference.connection);
          const item =
            connection &&
            (await loadCatalog(store, actor.userId, connection))?.items.find(
              (entry) => entry.id === reference.item,
            );
          if (item) {
            const { code: _code, ...rest } = reference;
            reference = { ...rest, ...(item.code && { code: true }) };
          }
        } else {
          if (!input.connectionId || !input.itemId || !input.site)
            throw new ClientError("BAD_REQUEST", "Pick a provider item and its site.");
          const connection = await ownConnection(actor, input.connectionId);
          if (!origins.includes(connection.origin))
            throw new ClientError("BAD_REQUEST", "This provider isn't available here.");
          const catalog = await loadCatalog(store, actor.userId, connection);
          const sharing = catalog?.sharing;
          if (sharing && input.scope !== "account")
            throw new ClientError("BAD_REQUEST", "Use the account vault for a shared collection.");
          if (sharing && "selected" in sharing)
            providerBotIds = sharing.bots === "any" ? ["*"] : sharing.bots;
          const item = catalog?.items.find((entry) => entry.id === input.itemId);
          const chosen = item && itemSite(item.urls, input.site);
          if (!item || !chosen)
            throw new ClientError("BAD_REQUEST", "Pick one of the item's HTTPS sites.");
          site = chosen;
          reference = {
            v: 1,
            connection: connection.id,
            item: item.id,
            fields: item.fields,
            ...(item.code && { code: true }),
          };
        }
        const title =
          input.title ?? existing?.row.title ?? (new URL(site).host.replace(/^www\./, "") || "");
        const save = (
          name: string,
          only: Pick<Parameters<typeof storeBotSecret>[0], "createOnly" | "unchanged">,
        ) =>
          storeBotSecret({
            prisma: deps.prisma,
            secretStore: deps.secrets,
            scope,
            destination: { name, origin: site, auth: { type: "login" } },
            plaintext: encodeExternalLoginReference(reference),
            title,
            note: input.note,
            ...only,
            credentialProvider: true,
            providerBotIds,
          });
        let name = input.name;
        if (name && existing) {
          // Only over the login read, so a sync that changed its fields meanwhile is kept.
          const { id, ciphertext } = existing.row;
          await save(name, { unchanged: { id, ciphertext } }).catch((error: unknown) => {
            if (isSecretAlreadySaved(error))
              throw new ClientError("CONFLICT", "The login was not saved.");
            throw error;
          });
        } else {
          name = await newVaultItemName(deps.prisma, scope, title, "login");
          await save(name, { createOnly: true });
        }
        const saved = await providerLogin(scope, name);
        if (!saved) throw new ClientError("CONFLICT", "The login was not saved.");
        return loginView(saved.row, saved.reference);
      }),
    },
  };
}
