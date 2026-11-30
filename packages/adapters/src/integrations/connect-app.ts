import type { AdapterContext, ManagedConnectorProvider } from "@rakazo/adapter-kit";
import { appConnectCard, matchAppCatalog, matchesAppConnection } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { loadOrganizationReconnectCheck } from "./connection-context.js";
import { DEFAULT_CONNECTOR_ID } from "./connector-registry.js";

const RECENT_MESSAGES = 50;

/**
 * The catalog's entry for an app, and whether its saved sign-in gives it tools: `works` is
 * undefined when the organization's shared sign-in or the member's own account could not be
 * checked.
 */
export async function appSignIn(
  providers: ManagedConnectorProvider[],
  context: AdapterContext,
  app: string,
) {
  const catalog = (
    await Promise.all(
      providers.map(async (provider) => {
        try {
          const query = await provider.catalog(context, app.trim());
          // A provider's text search may not recognize a featured alias such as gcal.
          const entries = matchAppCatalog(query, app) ? query : await provider.catalog(context);
          return entries
            .filter((entry) => entry.connectorId === provider.describe().id)
            .map((entry) => {
              const shared = context.connectedConnections?.some(
                (connection) =>
                  connection.organizationId &&
                  connection.connectorId === entry.connectorId &&
                  connection.externalId.toLowerCase() === entry.slug.toLowerCase(),
              );
              return shared ? { ...entry, connected: true } : entry;
            });
        } catch {
          return [];
        }
      }),
    )
  ).flat();
  // An app connected through any provider counts, even if another provider lists it first.
  const entry =
    matchAppCatalog(
      catalog.filter((item) => item.connected),
      app,
    ) ?? matchAppCatalog(catalog, app);
  if (!entry) return null;
  const provider = providers.find((provider) => provider.describe().id === entry.connectorId);
  const matching = context.connectedConnections?.filter(
    (row) =>
      row.connectorId === entry.connectorId &&
      row.externalId.toLowerCase() === entry.slug.toLowerCase(),
  );
  const sharedAccounts = matching?.filter((row) => row.organizationId) ?? [];
  const shared = sharedAccounts[0];
  const orgOnly = shared && !matching?.some((row) => !row.organizationId);
  const checkShared =
    orgOnly && provider
      ? await bestEffort(
          "check organization app sign-in",
          loadOrganizationReconnectCheck(provider, {
            ...context,
            organizationId: shared.organizationId,
          }),
        )
      : undefined;
  const needsReconnect =
    !orgOnly && entry.connected && provider?.needsReconnect
      ? await bestEffort("check app sign-in", provider.needsReconnect(context, entry.slug))
      : false;
  const reconnect = orgOnly
    ? checkShared &&
      sharedAccounts.every((row) =>
        checkShared({ provider: entry.slug, providerRef: row.providerRef ?? null }),
      )
    : needsReconnect;
  const unknown = orgOnly ? !checkShared : needsReconnect === undefined;
  return {
    entry,
    reconnect: Boolean(reconnect),
    works: unknown ? undefined : entry.connected && !reconnect,
    organizationConnectionId: orgOnly ? shared.id : undefined,
  };
}

/**
 * Catalog data is the only source of card content; serialize dedupe with the message write.
 * `acrossRuns` reuses a pending card the same person already has among the chat's recent
 * messages, from any of their runs.
 */
export async function connectApp(
  deps: { prisma: PrismaClient; events: ThreadEvents },
  providers: ManagedConnectorProvider[],
  context: AdapterContext,
  target: { id: string; spaceId: string; threadId: string; botId: string },
  app: unknown,
  effectId: string,
  options: {
    onCard?: (app: {
      connectorId: string;
      slug: string;
      name: string;
      organizationConnectionId?: string;
    }) => Promise<void>;
    acrossRuns?: boolean;
  } = {},
) {
  if (typeof app !== "string" || !app.trim() || app.length > 100) {
    return { error: "Provide an app name or slug of at most 100 characters." };
  }
  const signIn = await appSignIn(providers, context, app);
  if (!signIn) return { error: "No such app is available in the connector catalog." };
  const { entry, reconnect, organizationConnectionId } = signIn;
  if (signIn.works !== false)
    return {
      status: "connected",
      message: "This app is already connected and its tools are available.",
    };
  const block = {
    ...appConnectCard({ ...entry, connected: false }),
    ...(organizationConnectionId ? { organizationConnectionId } : {}),
  };
  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM threads WHERE id = ${target.threadId} FOR UPDATE`;
    const nonce = `connect-app:${effectId}`;
    const replayed = await tx.message.findFirst({
      where: { threadId: target.threadId, clientNonce: nonce },
      select: { id: true },
    });
    if (replayed) return null;
    // A later request needs a card tied to its own run, even when the app is the same.
    const recent = await tx.message.findMany({
      where: { threadId: target.threadId, ...(options.acrossRuns ? {} : { runId: target.id }) },
      select: { id: true, blocks: true, runId: true },
      orderBy: { createdAt: "desc" },
      take: RECENT_MESSAGES,
    });
    const pendingRunIds = recent
      .filter((message) =>
        storedMessageBlocks(message).some(
          (candidate) =>
            matchesAppConnection(candidate, entry.connectorId, entry.slug, DEFAULT_CONNECTOR_ID) &&
            candidate.status === "pending" &&
            candidate.organizationConnectionId === block.organizationConnectionId,
        ),
      )
      .flatMap((message) => (message.runId ? [message.runId] : []));
    // Another member's card in a shared chat is theirs to act on.
    const shown = options.acrossRuns
      ? pendingRunIds.length > 0 &&
        (await tx.run.count({ where: { id: { in: pendingRunIds }, userId: context.userId } })) > 0
      : pendingRunIds.length > 0;
    if (shown) return null;
    const message = await createThreadMessageInTransaction(tx, {
      threadId: target.threadId,
      botId: target.botId,
      runId: target.id,
      role: "bot",
      blocks: [block],
      clientNonce: nonce,
    });
    const event = await appendEventInTransaction(tx, {
      spaceId: target.spaceId,
      threadId: target.threadId,
      botId: target.botId,
      runId: target.id,
      type: "thread.message.created",
      payload: { messageId: message.id, role: "bot", blocks: [block] },
    });
    return event;
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  // The card is saved, so open chats catch up on their next read and its follow-up still runs.
  if (committed)
    await bestEffort(
      "app card notify",
      deps.events.notify(
        target.threadId,
        committed.seq,
        committed.firstResponse ? target.id : undefined,
      ),
    );
  if (options.onCard)
    await bestEffort(
      "app card follow-up",
      options.onCard({
        ...entry,
        ...(organizationConnectionId ? { organizationConnectionId } : {}),
      }),
    );
  const shown = committed ? "Connection card shown." : "Connection card already shown.";
  return {
    status: "pending",
    message: reconnect
      ? `${shown} The saved connection gives this app no tools, so the user must reconnect it. Wait for them to do so.`
      : `${shown} Wait for the user to connect the app.`,
  };
}
