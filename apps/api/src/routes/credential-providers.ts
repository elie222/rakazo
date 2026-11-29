import { randomBytes } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { StoredConnection } from "@rakazo/adapters";
import {
  CODE_CAPABLE_TOOLS,
  ComputerBusyError,
  ConnectionLimitError,
  canonicalProviderOrigin,
  catalogKind,
  connectionKey,
  connectionKind,
  createConnection,
  credentialProviderOriginsFor,
  deleteProviderRows,
  fetchProviderCatalog,
  findProviderLogin,
  listConnections,
  listVaultItems,
  loadAttestation,
  loadCatalog,
  loadConnection,
  makeStrictLoginBot,
  mirrorProviderLogins,
  newVaultItemName,
  pairableUserId,
  providerPairingString,
  refreshProviderLogins,
  StrictLoginBotError,
  saveConnection,
  storeBotSecret,
  strictLoginBotAttested,
  strictLoginBotKind,
} from "@rakazo/adapters";
import type {
  Actor,
  CredentialProviderConnection,
  ExternalLoginReference,
  ProviderCatalogItem,
  ProviderLogin,
  SettingsScope,
} from "@rakazo/contracts";
import { CREDENTIAL_PROVIDER_LIMIT, encodeExternalLoginReference } from "@rakazo/contracts";
import type { SecurityEventInput } from "@rakazo/db";
import { recordSecurityEvent } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { requireIdentityConfirmation } from "../auth/identity-confirmation.js";
import type { RouterContext } from "./context.js";
import { computerContext } from "./shared.js";

function connectionView(
  connection: StoredConnection,
  allowed: string[],
  catalog: { syncedAt: string; items: ProviderCatalogItem[] } | undefined,
): CredentialProviderConnection {
  return {
    id: connection.id,
    label: connection.label,
    origin: connection.origin,
    strict: connection.strict,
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

export function credentialProviderRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  const store = { prisma: deps.prisma, secretStore: deps.secrets };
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
    if (!origins.length) throw new ORPCError("NOT_FOUND");
    return origins;
  }

  async function ownConnection(actor: Actor, connectionId: string) {
    const connection = await loadConnection(store, actor.userId, connectionId);
    if (!connection) throw new ORPCError("NOT_FOUND", { message: "Provider not found" });
    return connection;
  }

  async function view(actor: Actor, connection: StoredConnection) {
    return connectionView(
      connection,
      credentialProviderOriginsFor(actor.userId),
      await loadCatalog(store, actor.userId, connection.id),
    );
  }

  /** A change that loosens how provider logins fill: recorded, and the account is told. */
  async function announce(actor: Actor, event: SecurityEventInput, subject: string) {
    await recordSecurityEvent(event);
    if (!deps.email) return;
    try {
      const user = await deps.prisma.user.findUniqueOrThrow({
        where: { id: actor.userId },
        select: { email: true },
      });
      await deps.email.send({
        to: user.email,
        subject,
        text: `${subject}\n\nIf this wasn't you, disconnect the credential provider in Settings and unpair it on the provider.`,
      });
    } catch (error) {
      getLogger().warn("credential provider notice not sent", {
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
  }

  async function hasStrictLoginBot(actor: Actor): Promise<boolean> {
    const rows = await deps.prisma.secret.findMany({
      where: { userId: actor.userId, spaceId: null, kind: { startsWith: strictLoginBotKind("") } },
      select: { kind: true },
    });
    for (const row of rows) {
      const botId = row.kind.slice(strictLoginBotKind("").length);
      const bot = await deps.prisma.bot.findFirst({
        where: { id: botId, userId: actor.userId },
        select: { spaceId: true },
      });
      if (
        bot &&
        (await strictLoginBotAttested(store, { botId, userId: actor.userId, spaceId: bot.spaceId }))
      )
        return true;
    }
    return false;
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
      fillWithoutAsking: reference.fillWithoutAsking,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  function storeError(error: unknown): unknown {
    if (error instanceof ORPCError) return error;
    if (error instanceof Error && error.message.startsWith("Invalid credential destination"))
      return new ORPCError("BAD_REQUEST", { message: error.message });
    return error;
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
          throw new ORPCError("BAD_REQUEST", { message: "This provider isn't available here." });
        if (!pairableUserId(actor.userId))
          throw new ORPCError("BAD_REQUEST", { message: "This account can't pair a provider." });
        const connection: StoredConnection = {
          id: `c${randomBytes(12).toString("base64url")}`,
          v: 1,
          label: input.label,
          origin,
          createdAt: new Date().toISOString(),
          strict: true,
        };
        try {
          await createConnection(store, actorScope(actor), connection, CREDENTIAL_PROVIDER_LIMIT);
        } catch (error) {
          if (!(error instanceof ConnectionLimitError)) throw error;
          throw new ORPCError("BAD_REQUEST", {
            message: `Disconnect a provider first; up to ${CREDENTIAL_PROVIDER_LIMIT} can be connected.`,
          });
        }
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
            throw new ORPCError("BAD_REQUEST", { message: "This provider isn't available here." });
          const key = randomBytes(32);
          await saveConnection(store, actorScope(actor), {
            ...connection,
            key: key.toString("base64url"),
          });
          // The provider has no new key yet: what it listed under the old one is not shown as synced.
          await deleteProviderRows(store, actor.userId, [catalogKind(connection.id)]);
          await announce(
            actor,
            {
              type: "credential.changed",
              userId: actor.userId,
              spaceId: actor.spaceId,
              metadata: {
                procedure: "credentialProviders.createPairing",
                kind: "credential_provider",
                connectionId: connection.id,
              },
            },
            "A credential provider was paired with your account",
          );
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
          throw new ORPCError("BAD_REQUEST", { message: "Pair this provider first." });
        let items: ProviderCatalogItem[];
        try {
          ({ items } = await fetchProviderCatalog(store, actorScope(actor), connection));
        } catch {
          // Logged where it failed, without the provider's answer.
          throw new ORPCError("BAD_GATEWAY", {
            message: "The provider didn't answer. Check that it is running and paired.",
          });
        }
        await mirrorProviderLogins(store, vaultScope(actor), connection.id, items);
        return view(actor, connection);
      }),
      setStrict: authed.credentialProviders.setStrict.handler(async ({ context, input }) => {
        const { actor } = context;
        available(actor);
        const connection = await ownConnection(actor, input.connectionId);
        if (connection.strict === input.strict) return view(actor, connection);
        if (!input.strict) await requireIdentityConfirmation(deps.auth, context);
        const updated = { ...connection, strict: input.strict };
        await saveConnection(store, actorScope(actor), updated);
        const event: SecurityEventInput = {
          type: "approval.policy.changed",
          userId: actor.userId,
          spaceId: actor.spaceId,
          metadata: {
            procedure: "credentialProviders.setStrict",
            kind: "credential_provider",
            connectionId: connection.id,
            strict: input.strict,
          },
        };
        if (input.strict) await recordSecurityEvent(event);
        else await announce(actor, event, "Strict fills were turned off for a credential provider");
        return view(actor, updated);
      }),
      disconnect: authed.credentialProviders.disconnect.handler(async ({ context, input }) => {
        const { actor } = context;
        await ownConnection(actor, input.connectionId);
        await deleteProviderRows(store, actor.userId, [
          connectionKind(input.connectionId),
          catalogKind(input.connectionId),
        ]);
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
          if ((item.auth as { type?: unknown } | null)?.type !== "login") continue;
          const login = await providerLogin(scope, item.name);
          if (login) logins.push(loginView(login.row, login.reference));
        }
        return logins;
      }),
      saveLogin: authed.credentialProviders.saveLogin.handler(async ({ context, input }) => {
        const { actor } = context;
        const origins = available(actor);
        const scope = vaultScope(actor, input.scope);
        const existing = input.name ? await providerLogin(scope, input.name) : undefined;
        if (input.name && !existing)
          throw new ORPCError("NOT_FOUND", { message: "Provider login not found" });
        let reference: ExternalLoginReference;
        let site: string;
        if (existing) {
          reference = existing.reference;
          site = existing.row.origin;
          // Whether the provider makes its codes follows the last sync, as each save reads it.
          const item = (await loadCatalog(store, actor.userId, reference.connection))?.items.find(
            (entry) => entry.id === reference.item,
          );
          if (item) {
            const { code: _code, ...rest } = reference;
            reference = { ...rest, ...(item.code && { code: true }) };
          }
        } else {
          if (!input.connectionId || !input.itemId || !input.site)
            throw new ORPCError("BAD_REQUEST", { message: "Pick a provider item and its site." });
          const connection = await ownConnection(actor, input.connectionId);
          if (!origins.includes(connection.origin))
            throw new ORPCError("BAD_REQUEST", { message: "This provider isn't available here." });
          const item = (await loadCatalog(store, actor.userId, connection.id))?.items.find(
            (entry) => entry.id === input.itemId,
          );
          const chosen = item && itemSite(item.urls, input.site);
          if (!item || !chosen)
            throw new ORPCError("BAD_REQUEST", { message: "Pick one of the item's HTTPS sites." });
          site = chosen;
          reference = {
            v: 1,
            connection: connection.id,
            item: item.id,
            fields: item.fields,
            fillWithoutAsking: false,
            ...(item.code && { code: true }),
          };
        }
        const turnsOn = input.fillWithoutAsking === true && !reference.fillWithoutAsking;
        if (turnsOn) {
          await requireIdentityConfirmation(deps.auth, context);
          if (!(await hasStrictLoginBot(actor)))
            throw new ORPCError("BAD_REQUEST", { message: "Make a bot a login bot first." });
        }
        if (input.fillWithoutAsking !== undefined)
          reference = { ...reference, fillWithoutAsking: input.fillWithoutAsking };
        const title =
          input.title ?? existing?.row.title ?? (new URL(site).host.replace(/^www\./, "") || "");
        const save = (name: string, createOnly: boolean) =>
          storeBotSecret({
            prisma: deps.prisma,
            secretStore: deps.secrets,
            scope,
            destination: { name, origin: site, auth: { type: "login" } },
            plaintext: encodeExternalLoginReference(reference),
            title,
            note: input.note,
            createOnly,
            credentialProvider: true,
          });
        let name = input.name;
        try {
          if (name) await save(name, false);
          else {
            name = await newVaultItemName(deps.prisma, scope, title, "login");
            await save(name, true);
          }
        } catch (error) {
          throw storeError(error);
        }
        if (turnsOn)
          await announce(
            actor,
            {
              type: "approval.policy.changed",
              userId: actor.userId,
              spaceId: actor.spaceId,
              metadata: {
                procedure: "credentialProviders.saveLogin",
                kind: "credential_provider_login",
                name,
                fillWithoutAsking: true,
              },
            },
            "A provider login now fills without asking",
          );
        const saved = await providerLogin(scope, name);
        if (!saved) throw new ORPCError("CONFLICT", { message: "The login was not saved." });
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
        try {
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
        } catch (error) {
          if (error instanceof StrictLoginBotError)
            throw new ORPCError("BAD_REQUEST", { message: error.message });
          if (error instanceof ComputerBusyError)
            throw new ORPCError("CONFLICT", { message: "Computer is busy" });
          throw error;
        }
      }),
    },
  };
}
