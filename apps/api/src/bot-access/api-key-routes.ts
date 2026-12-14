import { MCP_SCOPE } from "@autobots/auth/mcp-oauth-config";
import type { ApiKey } from "@autobots/contracts";
import { API_KEYS_PAGE_PATH } from "@autobots/contracts";
import { mcpClientLabel } from "@autobots/contracts/mcp-paths";
import { ClientError } from "@autobots/core";
import { accountPreferencesChangesScope } from "@autobots/db";
import { requireIdentityConfirmation } from "../auth/identity-confirmation.js";
import type { RouterContext } from "../routes/context.js";

/** Plenty for every script someone runs; a cap keeps a stolen session from minting thousands. */
export const MAX_API_KEYS_PER_ACCOUNT = 50;

const LISTED = { id: true, name: true, start: true, createdAt: true, lastRequest: true } as const;

function apiKeyDto(row: {
  id: string;
  name: string | null;
  start: string | null;
  createdAt: Date;
  lastRequest: Date | null;
}): ApiKey {
  return {
    id: row.id,
    name: row.name ?? "",
    start: row.start,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastRequest?.toISOString() ?? null,
  };
}

/** The account's API keys. They belong to the person, not the Space they are signed in to. */
export function apiKeysRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  const notify = (userId: string) =>
    deps.events.publishSpaceChange?.(accountPreferencesChangesScope(userId), "preferences");
  return {
    mcpConsent: authed.mcpConsent.handler(async ({ context, input }) => {
      if (!context.browserSessionCookie)
        throw new ClientError("UNAUTHORIZED", "MCP consent requires a browser sign-in");
      if (!deps.auth.api.oauth2Consent)
        throw new ClientError("NOT_FOUND", "MCP sign-in is unavailable");
      const { answerMcpConsent } = await import("@autobots/auth/mcp-oauth");
      const result = await answerMcpConsent(deps.auth, context.browserSessionCookie, input);
      if (input.accept) await notify(context.actor.userId);
      return result;
    }),
    mcpClients: {
      list: authed.mcpClients.list.handler(async ({ context }) => {
        const consents = await deps.prisma.oauthConsent.findMany({
          where: { userId: context.actor.userId, scopes: { has: MCP_SCOPE } },
          distinct: ["clientId"],
          orderBy: { updatedAt: "desc" },
          select: { clientId: true, client: { select: { redirectUris: true } } },
        });
        return consents.map(({ clientId, client }) => ({
          id: clientId,
          label: mcpClientLabel(client.redirectUris[0]),
        }));
      }),
      disconnect: authed.mcpClients.disconnect.handler(async ({ context, input }) => {
        const userId = context.actor.userId;
        const where = { userId, clientId: input.id };
        await deps.prisma.$transaction(async (tx) => {
          const { count } = await tx.oauthConsent.deleteMany({ where });
          if (!count) throw new ClientError("NOT_FOUND", "MCP client connection not found");
          // Old refresh and access tokens must stay revoked if this client is approved again.
          await tx.oauthRefreshToken.deleteMany({ where });
          await tx.oauthAccessToken.deleteMany({ where });
        });
        await notify(userId);
        return { ok: true as const };
      }),
    },
    apiKeys: {
      settingsPage: authed.apiKeys.settingsPage.handler(() => ({
        url: new URL(API_KEYS_PAGE_PATH, deps.env.webOrigin).href,
      })),
      list: authed.apiKeys.list.handler(async ({ context }) => {
        const rows = await deps.prisma.apiKey.findMany({
          where: { referenceId: context.actor.userId },
          orderBy: { createdAt: "desc" },
          select: LISTED,
        });
        return rows.map(apiKeyDto);
      }),
      create: authed.apiKeys.create.handler(async ({ context, input }) => {
        // A key outlives the session that made it, so the person proves it's them first.
        await requireIdentityConfirmation(deps.auth, context);
        const count = await deps.prisma.apiKey.count({
          where: { referenceId: context.actor.userId },
        });
        const maxApiKeys = deps.env.maxApiKeysPerAccount ?? MAX_API_KEYS_PER_ACCOUNT;
        if (count >= maxApiKeys)
          throw new ClientError("CONFLICT", "Delete a key before adding another");
        const created = await deps.auth.createApiKey(context.actor.userId, input.name);
        await notify(context.actor.userId);
        return {
          ...apiKeyDto({ ...created, createdAt: new Date(created.createdAt), lastRequest: null }),
          key: created.key,
        };
      }),
      revoke: authed.apiKeys.revoke.handler(async ({ context, input }) => {
        const { count } = await deps.prisma.apiKey.deleteMany({
          where: { id: input.id, referenceId: context.actor.userId },
        });
        if (count === 0) throw new ClientError("NOT_FOUND", "Not Found");
        await notify(context.actor.userId);
        return { ok: true as const };
      }),
    },
  };
}
