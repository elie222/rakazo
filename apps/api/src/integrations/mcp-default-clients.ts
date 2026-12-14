import type {
  McpOAuthDefaultClientSettings,
  McpOAuthDefaultClients,
  SecretCleanup,
} from "@autobots/adapters";
import {
  cleanUpUnsavedSecret,
  finishSecretCleanup,
  MCP_OAUTH_DEFAULT_CLIENTS_RECORD,
  MCP_OAUTH_DEFAULT_CLIENTS_ROW,
  parseMcpOAuthDefaultClients,
  recordSecretCleanup,
  savedSecretIn,
} from "@autobots/adapters";
import type {
  Actor,
  McpDefaultOAuthClientInput,
  McpDefaultOAuthClients,
} from "@autobots/contracts";
import { ClientError } from "@autobots/core";
import { Prisma, recordSecurityEvent, withTransactionRetry } from "@autobots/db";
import { requireAdmin } from "../auth/admins.js";
import type { RouterDeps } from "../router.js";

export type McpDefaultClientDeps = Pick<RouterDeps, "prisma" | "secrets" | "jobs"> & {
  env: Pick<RouterDeps["env"], "adminEmails">;
  defaults: McpOAuthDefaultClientSettings;
};

function view(clients: McpOAuthDefaultClients, fromEnvironment: boolean): McpDefaultOAuthClients {
  return {
    clients: Object.entries(clients).map(([issuer, client]) => ({
      issuer,
      clientId: client.client_id,
      secretSaved: Boolean(client.client_secret),
      servers: client.servers,
      scope: client.scope ?? null,
      authorizationParams: client.authorization_params ?? null,
    })),
    fromEnvironment,
  };
}

export async function getMcpDefaultClients(
  deps: McpDefaultClientDeps,
  actor: Actor,
): Promise<McpDefaultOAuthClients> {
  await requireAdmin(deps, actor.userId);
  const saved = await deps.defaults.saved();
  return view(saved?.clients ?? {}, !saved && (await deps.defaults.usesFallback()));
}

/**
 * Adds a client, or replaces the one saved for its issuer. The first one saved here replaces the
 * environment's clients, as the other settings an admin saves do.
 */
export async function saveMcpDefaultClient(
  deps: McpDefaultClientDeps,
  actor: Actor,
  input: McpDefaultOAuthClientInput,
): Promise<McpDefaultOAuthClients> {
  await requireAdmin(deps, actor.userId);
  return replaceClients(deps, actor, (clients) => {
    const issuer = new URL(input.issuer).href;
    const rest = Object.fromEntries(Object.entries(clients).filter(([key]) => key !== issuer));
    // A blank secret keeps the saved one for the same client, which still goes only to this issuer.
    const previous = Object.hasOwn(clients, issuer) ? clients[issuer] : undefined;
    const secret =
      input.clientSecret ||
      (previous?.client_id === input.clientId ? previous.client_secret : undefined);
    return {
      ...rest,
      [issuer]: {
        client_id: input.clientId,
        ...(secret ? { client_secret: secret } : {}),
        ...(input.scope ? { scope: input.scope } : {}),
        ...(input.authorizationParams ? { authorization_params: input.authorizationParams } : {}),
        // Only the origin decides which servers may use it, so a pasted server URL is enough.
        servers: input.servers.map((server) => new URL(server).origin),
      },
    };
  });
}

/** Removing the last one goes back to the environment's clients. */
export async function removeMcpDefaultClient(
  deps: McpDefaultClientDeps,
  actor: Actor,
  issuer: string,
): Promise<McpDefaultOAuthClients> {
  await requireAdmin(deps, actor.userId);
  const key = URL.canParse(issuer) ? new URL(issuer).href : issuer;
  return replaceClients(deps, actor, (clients) =>
    Object.fromEntries(Object.entries(clients).filter(([saved]) => saved !== key)),
  );
}

async function replaceClients(
  deps: McpDefaultClientDeps,
  actor: Actor,
  change: (clients: McpOAuthDefaultClients) => Record<string, unknown>,
): Promise<McpDefaultOAuthClients> {
  const before = await deps.defaults.saved();
  const raw = JSON.stringify(change(before?.clients ?? {}));
  let clients: McpOAuthDefaultClients;
  try {
    // The same rules as the environment's value. Errors name the field, never its value.
    clients = parseMcpOAuthDefaultClients(raw, "Default client");
  } catch (error) {
    throw new ClientError("BAD_REQUEST", error instanceof Error ? error.message : String(error));
  }
  const empty = Object.keys(clients).length === 0;
  if (empty && !before) return getMcpDefaultClients(deps, actor);
  const stored = empty
    ? undefined
    : await deps.secrets.put(
        JSON.stringify(clients),
        {
          operationId: "mcp-default-clients",
          traceId: "mcp-default-clients",
          spaceId: actor.spaceId,
          userId: actor.userId,
          signal: new AbortController().signal,
        },
        { recordId: MCP_OAUTH_DEFAULT_CLIENTS_RECORD },
      );
  const where = { id: MCP_OAUTH_DEFAULT_CLIENTS_ROW };
  const dropped = await withTransactionRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        const current = await tx.integrationProviderConfig.findUnique({ where });
        // Another admin saved since this read; their change would be lost.
        if (current?.ciphertext !== before?.ciphertext)
          throw new ClientError("CONFLICT", "The default clients changed. Try again.");
        if (stored) {
          await tx.integrationProviderConfig.upsert({
            where,
            create: { ...where, ciphertext: stored.ciphertext },
            update: { ciphertext: stored.ciphertext },
          });
          await savedSecretIn(deps, tx, stored.ciphertext);
        } else await tx.integrationProviderConfig.delete({ where });
        const cleanup = current ? secretCleanup(current.ciphertext) : undefined;
        if (cleanup) await recordSecretCleanup(deps, tx, cleanup);
        return cleanup;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  ).catch(async (error: unknown) => {
    if (stored) await cleanUpUnsavedSecret(deps, secretCleanup(stored.ciphertext));
    throw error;
  });
  await recordSecurityEvent({
    type: !before ? "credential.created" : empty ? "credential.deleted" : "credential.changed",
    userId: actor.userId,
    spaceId: actor.spaceId,
    metadata: { procedure: "mcp.defaultClients", kind: "mcp_oauth_default_clients" },
  });
  if (dropped) await finishSecretCleanup(deps, dropped);
  return view(clients, empty && (await deps.defaults.usesFallback()));
}

function secretCleanup(ref: string): SecretCleanup {
  return { kind: "secret_tables", recordId: MCP_OAUTH_DEFAULT_CLIENTS_RECORD, ref };
}
