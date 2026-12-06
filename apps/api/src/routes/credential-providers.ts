import { randomBytes } from "node:crypto";
import type { StoredCatalog, StoredConnection, StoredSave } from "@rakazo/adapters";
import {
  CODE_CAPABLE_TOOLS,
  canonicalProviderOrigin,
  catalogKind,
  connectionKey,
  connectionKind,
  createConnection,
  credentialProviderOriginsFor,
  deleteProviderRows,
  fetchProviderCatalog,
  findProviderLogin,
  forgetConnectionLogins,
  forgetConnectionSaves,
  isSecretAlreadySaved,
  isUnreadableVaultValue,
  listConnections,
  listProviderSaves,
  listVaultItems,
  loadAttestation,
  loadCatalog,
  loadConnection,
  makeStrictLoginBot,
  mirrorProviderLogins,
  newVaultItemName,
  pairableUserId,
  providerPairingString,
  providerSaveNow,
  providerSaveTargets,
  refreshProviderLogins,
  saveConnection,
  startProviderSave,
  storeBotSecret,
  strictLoginBotAttested,
} from "@rakazo/adapters";
import type {
  Actor,
  CredentialProviderConnection,
  ExternalLoginReference,
  ProviderLogin,
  ProviderSaveView,
  SettingsScope,
} from "@rakazo/contracts";
import {
  BotSecretAuth,
  CREDENTIAL_PROVIDER_LIMIT,
  encodeExternalLoginReference,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { recordSecurityEvent } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { requireIdentityConfirmation } from "../auth/identity-confirmation.js";
import type { RouterContext } from "./context.js";
import { computerContext } from "./shared.js";

function connectionView(
  connection: StoredConnection,
  allowed: string[],
  catalog: StoredCatalog | undefined,
): CredentialProviderConnection {
  return {
    id: connection.id,
    label: connection.label,
    origin: connection.origin,
    paired: Boolean(connectionKey(connection)),
    allowed: allowed.includes(connection.origin),
    createdAt: connection.createdAt,
    syncedAt: catalog?.syncedAt ?? null,
    items: catalog?.items ?? [],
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

function saveView(save: StoredSave): ProviderSaveView {
  return {
    requestId: save.requestId,
    connectionId: save.connectionId,
    title: save.title,
    site: save.site,
    state: save.state,
    code: save.code,
    expiresAt: save.expiresAt,
    login: save.login ?? null,
  };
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
        return {
          available: origins.length > 0,
          origins,
          connections: await Promise.all(
            connections.map((connection) => view(context.actor, connection)),
          ),
        };
      }),
      connect: authed.credentialProviders.connect.handler(async ({ context, input }) => {
        const { actor } = context;
        const origins = available(actor);
        const origin = canonicalProviderOrigin(input.origin.trim());
        if (!origin || !origins.includes(origin))
          throw new ClientError("BAD_REQUEST", "This provider isn't available here.");
        if (!pairableUserId(actor.userId))
          throw new ClientError("BAD_REQUEST", "This account can't pair a provider.");
        const connection: StoredConnection = {
          id: `c${randomBytes(12).toString("base64url")}`,
          v: 1,
          label: input.label,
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
        return view(actor, connection);
      }),
      createPairing: authed.credentialProviders.createPairing.handler(
        async ({ context, input }) => {
          const { actor } = context;
          const origins = available(actor);
          await requireIdentityConfirmation(deps.auth, context);
          const connection = await ownConnection(actor, input.connectionId);
          if (!origins.includes(connection.origin) || connection.revokedAt)
            throw new ClientError("BAD_REQUEST", "This provider isn't available here.");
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
        const key = connectionKey(connection);
        if (!key || !origins.includes(connection.origin))
          throw new ClientError("BAD_REQUEST", "Pair this provider first.");
        await fetchProviderCatalog(store, actorScope(actor), connection);
        await mirrorProviderLogins(store, vaultScope(actor));
        return view(actor, connection);
      }),
      disconnect: authed.credentialProviders.disconnect.handler(async ({ context, input }) => {
        const { actor } = context;
        await ownConnection(actor, input.connectionId);
        await deleteProviderRows(store, actor.userId, [
          connectionKind(input.connectionId),
          catalogKind(input.connectionId),
        ]);
        await forgetConnectionLogins(store, actorScope(actor), input.connectionId);
        await forgetConnectionSaves(store, actor.userId, input.connectionId);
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
        // Nothing to read for someone the deployment names no provider for.
        if (!credentialProviderOriginsFor(context.actor.userId).length) return [];
        const scope = vaultScope(context.actor, input?.scope);
        await refreshed(scope);
        const logins: ProviderLogin[] = [];
        for (const item of await listVaultItems(deps.prisma, deps.secrets, scope)) {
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
          const item = (await loadCatalog(store, actor.userId, connection))?.items.find(
            (entry) => entry.id === input.itemId,
          );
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
      loginBot: authed.credentialProviders.loginBot.handler(async ({ context, input }) => {
        const { actor } = context;
        const attestation = await loadAttestation(store, actor.userId, input.botId);
        const attested = await strictLoginBotAttested(store, {
          botId: input.botId,
          userId: actor.userId,
          spaceId: actor.spaceId,
        });
        return { botId: input.botId, attested, at: attested ? (attestation?.at ?? null) : null };
      }),
      makeLoginBot: authed.credentialProviders.makeLoginBot.handler(async ({ context, input }) => {
        const { actor } = context;
        available(actor);
        const { at } = await makeStrictLoginBot(
          { ...deps, secretStore: deps.secrets },
          actor,
          input.botId,
          computerContext(actor, input.botId, "login-bot"),
        );
        await recordSecurityEvent({
          type: "approval.policy.changed",
          userId: actor.userId,
          spaceId: actor.spaceId,
          metadata: {
            procedure: "credentialProviders.makeLoginBot",
            kind: "strict_login_bot",
            botId: input.botId,
            tools: CODE_CAPABLE_TOOLS.length,
          },
        });
        return { botId: input.botId, attested: true, at };
      }),
      saveTargets: authed.credentialProviders.saveTargets.handler(({ context, input }) =>
        providerSaveTargets(store, vaultScope(context.actor, input?.scope)),
      ),
      // Only a signed-in person saves, after confirming it's them: no tool or run reaches this.
      requestSave: authed.credentialProviders.requestSave.handler(async ({ context, input }) => {
        await requireIdentityConfirmation(deps.auth, context);
        const site = canonicalProviderOrigin(
          URL.canParse(input.site) ? new URL(input.site).origin : "",
        );
        if (!site?.startsWith("https://"))
          throw new ClientError("BAD_REQUEST", "Enter the site as an HTTPS address.");
        const save = await startProviderSave(store, vaultScope(context.actor, input.scope), {
          connectionId: input.connectionId,
          bot: input.bot,
          site,
          title: input.title || new URL(site).host.replace(/^www\./, ""),
          fields: input.fields,
          ...(input.otp ? { otp: input.otp } : {}),
        });
        return saveView(save);
      }),
      saveStatus: authed.credentialProviders.saveStatus.handler(async ({ context, input }) =>
        saveView(await providerSaveNow(store, context.actor.userId, input.requestId)),
      ),
      saves: authed.credentialProviders.saves.handler(async ({ context, input }) => {
        if (!credentialProviderOriginsFor(context.actor.userId).length) return [];
        const saves = await listProviderSaves(store, vaultScope(context.actor, input?.scope));
        return saves.map(saveView);
      }),
    },
  };
}
