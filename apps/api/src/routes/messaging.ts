import { createAdapterContext, MessagingInstallRefusedError } from "@rakazo/adapter-kit";
import { deploymentMessagingDescriptor } from "@rakazo/adapters";
import { ClientError, displayName, messagingProviderName } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  assertCanChangeBot,
  canViewBot,
  crossSpaceCommunicationAllowed,
  formatMessagingLinkCode,
  isPrivateBot,
  issueMessagingLinkCode,
  isUniqueViolation,
  lockLinkableBot,
  messagingLinkableBotsWhere,
  runAsSystem,
  sharedBotMessagingIdentity,
  spaceIsShared,
} from "@rakazo/db";
import { ZodError } from "zod";
import { adminSelect, isVerifiedAdmin } from "../auth/admins.js";
import type { RouterContext } from "./context.js";

async function canManageMessaging(deps: RouterContext["deps"], userId: string) {
  const user = await deps.prisma.user.findUnique({
    where: { id: userId },
    select: { ...adminSelect, canManageMessaging: true },
  });
  return (
    isVerifiedAdmin(deps.env.adminEmails ?? [], user) ||
    Boolean(user?.emailVerified && user.canManageMessaging)
  );
}

class MessagingAccessDeniedError extends ClientError {
  constructor() {
    super("FORBIDDEN", "Forbidden");
  }
}

class MessagingFeatureUnavailableError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "Bad Request");
  }
}

class MessagingResourceNotFoundError extends ClientError {
  constructor() {
    super("NOT_FOUND", "Not Found");
  }
}

class MessagingLinkRefusedError extends ClientError {
  constructor(message: string) {
    super("BAD_REQUEST", message);
  }
}

async function requireMessagingAccess(deps: RouterContext["deps"], userId: string) {
  if (!(await canManageMessaging(deps, userId))) throw new MessagingAccessDeniedError();
}

export function messagingRoutes(ctx: RouterContext) {
  const { deps, repos, authed } = ctx;
  return {
    messaging: {
      installations: {
        list: authed.messaging.installations.list.handler(async ({ context }) => {
          if (!deps.messagingInstallations)
            return { available: false, installations: [], personalLinkAvailable: false };
          const [{ installations, bots }, personalLinkAvailable] = await Promise.all([
            deps.messagingInstallations.list(context.actor),
            deps.messagingInstallations.canLinkPersonalMessages(context.actor),
          ]);
          return { available: true, installations, bots, personalLinkAvailable };
        }),
        start: authed.messaging.installations.start.handler(async ({ context, input }) => {
          if (!deps.messagingInstallations) throw new MessagingFeatureUnavailableError();
          return { url: await deps.messagingInstallations.start(context.actor, input.botId) };
        }),
        complete: authed.messaging.installations.complete.handler(async ({ context, input }) => {
          if (!deps.messagingInstallations) throw new MessagingFeatureUnavailableError();
          try {
            await deps.messagingInstallations.complete(context.actor, input.state, input.code);
          } catch (error) {
            if (error instanceof MessagingInstallRefusedError)
              throw new ClientError("BAD_REQUEST", "Bad Request");
            throw error;
          }
          return { ok: true as const };
        }),
        remove: authed.messaging.installations.remove.handler(async ({ context, input }) => {
          if (!deps.messagingInstallations) throw new MessagingFeatureUnavailableError();
          await deps.messagingInstallations.remove(context.actor, input.id);
          return { ok: true as const };
        }),
        setBot: authed.messaging.installations.setBot.handler(async ({ context, input }) => {
          if (!deps.messagingInstallations) throw new MessagingFeatureUnavailableError();
          await deps.messagingInstallations.setBot(context.actor, input.id, input.botId);
          return { ok: true as const };
        }),
      },
      status: authed.messaging.status.handler(async ({ context, input }) => {
        const userId = context.actor.userId;
        const identities = await acrossChatIdentities(() =>
          deps.prisma.messagingIdentity.findMany({
            where: { userId },
            orderBy: { createdAt: "asc" },
          }),
        );
        const bots = input?.includeLinkableBots
          ? await runAsSystem("list a person's bots available to messaging", () =>
              deps.prisma.bot.findMany({
                where: messagingLinkableBotsWhere(userId),
                select: {
                  id: true,
                  name: true,
                  spaceId: true,
                  userId: true,
                  space: { select: { name: true } },
                },
                orderBy: [{ name: "asc" }, { id: "asc" }],
              }),
            )
          : undefined;
        const linked = new Set(identities.map((identity) => identity.botId));
        const providers =
          (await deps.messaging?.resolveProviders?.()) ?? deps.messaging?.providers ?? [];
        // Only a bot's creator starts its routines from chat, so only they learn it answers channels.
        const channelBot = deps.messaging?.channelBot;
        const ownsChannelBot =
          channelBot &&
          (await runAsSystem("find the caller's channel bot", () =>
            deps.prisma.bot.findFirst({
              where: { id: channelBot.botId, userId, archivedAt: null },
              select: { id: true },
            }),
          ));
        // Workspace installations replace the server-wide setup of their chat app.
        const workspaceProvider = deps.messagingInstallations?.provider.provider;
        // A disconnected workspace keeps its rooms but no longer answers them; a reinstall
        // starts new rooms keyed by its own installation.
        const installations = workspaceProvider
          ? await runAsSystem("list the Space's connected chat workspaces", () =>
              deps.prisma.messagingInstallation.findMany({
                where: { spaceId: context.actor.spaceId, provider: workspaceProvider },
                select: { id: true, workspaceId: true },
              }),
            )
          : [];
        // A channel can answer as another of its owner's bots than its workspace's own.
        const rooms = await deps.prisma.externalConversation.groupBy({
          by: ["botId", "provider"],
          where: {
            spaceId: context.actor.spaceId,
            bot: { userId, archivedAt: null },
            ...(workspaceProvider && {
              OR: [
                { provider: { not: workspaceProvider } },
                ...installations.map(({ id, workspaceId }) => ({
                  provider: workspaceProvider,
                  workspaceId,
                  externalKey: { startsWith: `${id}:` },
                })),
              ],
            }),
          },
        });
        const channelBots = new Map<string, { botId: string; provider: string }>();
        if (ownsChannelBot) {
          for (const provider of providers) {
            if (provider === workspaceProvider || !channelBot.carries(provider)) continue;
            channelBots.set(`${channelBot.botId}\0${provider}`, {
              botId: channelBot.botId,
              provider,
            });
          }
        }
        for (const { botId, provider } of rooms) {
          if (!providers.includes(provider)) continue;
          channelBots.set(`${botId}\0${provider}`, { botId, provider });
        }
        const personalLinqAvailable = Boolean(deps.personalLinq);
        const canManageDeployment = deps.deploymentMessagingSettings
          ? await canManageMessaging(deps, userId)
          : false;
        const availableApps = new Set(providers.map(messagingProviderName));
        if (workspaceProvider) availableApps.add(messagingProviderName(workspaceProvider));
        if (personalLinqAvailable) {
          availableApps.add(messagingProviderName("linq"));
          availableApps.add(messagingProviderName("linq-whatsapp"));
        }
        const setupApps = [
          ...new Set(deps.deploymentMessagingSettings?.providers().map(messagingProviderName)),
        ].filter((name) => !availableApps.has(name));
        const baseEnabled = deps.messaging?.resolveProviders
          ? providers.length > 0 || Boolean(deps.messagingInstallations)
          : (deps.messaging?.enabled ?? false);
        const enabled = baseEnabled || personalLinqAvailable || canManageDeployment;
        return {
          enabled,
          providers,
          addresses:
            (await deps.messaging?.resolveAddresses?.(context.signal)) ??
            deps.messaging?.addresses ??
            {},
          openSignup: deps.messaging?.openSignup ?? false,
          ...(personalLinqAvailable && { personalLinqAvailable }),
          ...(canManageDeployment && { canManageDeployment }),
          ...(setupApps.length && { setupApps }),
          identities: await Promise.all(
            identities.map(async (identity) => ({
              ...(await messagingIdentityDto(deps.prisma, userId, identity)),
              ...((await deps.messagingDelivery?.allowsUnsolicitedDirect?.(identity.provider)) ===
              false
                ? { replyOnly: true }
                : {}),
            })),
          ),
          ...(bots && {
            linkableBots: bots
              .filter(({ id }) => !linked.has(id))
              .map(({ id, name, spaceId, space }) => ({
                id,
                name,
                spaceId,
                spaceName: space.name,
              })),
            // Only their own bot can answer for a workspace they connect.
            hasWorkspaceBot: bots.some(
              (bot) => bot.spaceId === context.actor.spaceId && bot.userId === userId,
            ),
          }),
          ...(channelBots.size > 0 && { channelBots: [...channelBots.values()] }),
          ...(workspaceProvider && { workspaceProviders: [workspaceProvider] }),
        };
      }),
      link: {
        start: authed.messaging.link.start.handler(async ({ context, input }) => {
          // Any of the user's bots, so a workspace's DMs link from whichever space is open.
          const bot = await runAsSystem("find a bot to link a chat app", () =>
            deps.prisma.bot.findFirst({
              where: {
                id: input.botId,
                ...messagingLinkableBotsWhere(context.actor.userId),
              },
              select: { id: true, spaceId: true, conversationMode: true },
            }),
          );
          if (!bot) throw new MessagingResourceNotFoundError();
          const privateChats = isPrivateBot(bot);
          // One chat identity per chat: delivery mirrors a reply to exactly one
          // conversation. A private bot keeps one chat per member, so one each.
          // The bot may live in another space, so look across them.
          const linked = await acrossChatIdentities(() =>
            deps.prisma.messagingIdentity.findFirst({
              where: {
                botId: bot.id,
                ...(privateChats ? { userId: context.actor.userId } : {}),
              },
              select: { id: true },
            }),
          );
          if (linked) {
            throw new MessagingLinkRefusedError(
              "That bot is already linked to a chat app; unlink it first.",
            );
          }
          const issued = await issueMessagingLinkCode(
            deps.prisma,
            {
              userId: context.actor.userId,
              spaceId: bot.spaceId,
              botId: bot.id,
            },
            { signal: context.signal },
          );
          const shared = !privateChats && (await spaceIsShared(deps.prisma, bot.spaceId));
          return {
            code: formatMessagingLinkCode(issued.code),
            expiresAt: issued.expiresAt.toISOString(),
            ...(shared ? { shared } : {}),
          };
        }),
      },
      identities: {
        setBot: authed.messaging.identities.setBot.handler(async ({ context, input }) => {
          const identity = await acrossChatIdentities(() =>
            deps.prisma.messagingIdentity.findFirst({
              where: { id: input.identityId, userId: context.actor.userId },
            }),
          );
          if (!identity) throw new MessagingResourceNotFoundError();
          // A workspace install delivers DMs only into its own space, so moving
          // the link elsewhere would silently drop them.
          if (identity.installationId && identity.spaceId !== context.actor.spaceId) {
            throw new MessagingLinkRefusedError(
              "Pick a bot in the space this Slack workspace is connected to.",
            );
          }
          const bot = await deps.prisma.bot.findFirst({
            where: {
              id: input.botId,
              spaceId: context.actor.spaceId,
              ...messagingLinkableBotsWhere(context.actor.userId),
            },
            select: { id: true },
          });
          if (!bot) throw new MessagingResourceNotFoundError();
          try {
            const updated = await acrossChatIdentities(() =>
              deps.prisma.$transaction(async (tx) => {
                const target = {
                  botId: bot.id,
                  spaceId: context.actor.spaceId,
                  userId: context.actor.userId,
                };
                if (!(await lockLinkableBot(tx, target)))
                  throw new MessagingResourceNotFoundError();
                return tx.messagingIdentity.update({
                  where: { id: identity.id },
                  // The identity must live in the bot's space: runs resolve
                  // credentials, memory, and approval rules from run.spaceId.
                  data: { botId: bot.id, spaceId: context.actor.spaceId },
                });
              }),
            );
            return messagingIdentityDto(deps.prisma, context.actor.userId, updated);
          } catch (error) {
            // The target chat is already linked elsewhere.
            if (isUniqueViolation(error)) {
              throw new MessagingLinkRefusedError("That bot is already linked to a chat app.");
            }
            throw error;
          }
        }),
        unlink: authed.messaging.identities.unlink.handler(async ({ context, input }) => {
          const { count } = await acrossChatIdentities(() =>
            deps.prisma.messagingIdentity.deleteMany({
              where: { id: input.identityId, userId: context.actor.userId },
            }),
          );
          if (count === 0) throw new MessagingResourceNotFoundError();
          return { ok: true as const };
        }),
      },
      channels: {
        list: authed.messaging.channels.list.handler(async ({ context }) => {
          const identities = await messagingIdentitiesFor(deps.prisma, context.actor.userId);
          if (identities.length === 0) return [];
          const memberships = await deps.prisma.messagingChannelMember.findMany({
            where: { identityId: { in: identities.map((identity) => identity.id) } },
            include: { channel: { include: { members: ACTIVE_CHANNEL_MEMBERS } } },
            orderBy: { updatedAt: "desc" },
          });
          return memberships.map((membership) => messagingChannelDto(membership));
        }),
        respond: authed.messaging.channels.respond.handler(async ({ context, input }) => {
          const identities = await messagingIdentitiesFor(deps.prisma, context.actor.userId);
          const membership = identities.length
            ? await deps.prisma.messagingChannelMember.findFirst({
                where: {
                  id: input.membershipId,
                  identityId: { in: identities.map((identity) => identity.id) },
                },
                include: { channel: { include: { members: ACTIVE_CHANNEL_MEMBERS } } },
              })
            : null;
          if (membership?.status !== "invited") {
            throw new MessagingResourceNotFoundError();
          }
          const { count } = await deps.prisma.messagingChannelMember.updateMany({
            where: { id: membership.id, status: "invited" },
            data: { status: input.accept ? "approved" : "declined" },
          });
          if (count === 0) {
            // Lost a race with leave/sweep: approval must not resurrect a
            // departed member.
            throw new MessagingResourceNotFoundError();
          }
          const updated = await deps.prisma.messagingChannelMember.findUniqueOrThrow({
            where: { id: membership.id },
            include: { channel: { include: { members: ACTIVE_CHANNEL_MEMBERS } } },
          });
          return messagingChannelDto(updated);
        }),
        leave: authed.messaging.channels.leave.handler(async ({ context, input }) => {
          const identities = await messagingIdentitiesFor(deps.prisma, context.actor.userId);
          const membership = identities.length
            ? await deps.prisma.messagingChannelMember.findFirst({
                where: {
                  id: input.membershipId,
                  identityId: { in: identities.map((identity) => identity.id) },
                },
              })
            : null;
          if (!membership) throw new MessagingResourceNotFoundError();
          await deps.prisma.messagingChannelMember.update({
            where: { id: membership.id },
            data: { status: "left" },
          });
          return { ok: true as const };
        }),
      },
      connections: {
        list: authed.messaging.connections.list.handler(async ({ context }) => {
          const botIds = await ownLinkedBotIds(deps.prisma, context.actor.userId);
          if (botIds.length === 0) return [];
          const connections = await deps.prisma.agentConnection.findMany({
            where: {
              OR: [{ requesterBotId: { in: botIds } }, { targetBotId: { in: botIds } }],
            },
            orderBy: { updatedAt: "desc" },
          });
          const myBotIds = new Set(botIds);
          return Promise.all(
            connections.map((connection) =>
              messagingConnectionDto(deps.prisma, myBotIds, connection),
            ),
          );
        }),
        respond: authed.messaging.connections.respond.handler(async ({ context, input }) => {
          const myBotIds = new Set(await ownLinkedBotIds(deps.prisma, context.actor.userId));
          const connection = myBotIds.size
            ? await deps.prisma.agentConnection.findFirst({
                where: {
                  id: input.connectionId,
                  targetBotId: { in: [...myBotIds] },
                  status: "pending",
                },
              })
            : null;
          if (!connection) throw new MessagingResourceNotFoundError();
          // Resolve reply-only eligibility before acquiring the interactive transaction row lock.
          let preloadedRequesterProvider: string | null = null;
          let preloadedAllowsRequesterDm = true;
          if (input.accept && deps.messagingDelivery?.allowsUnsolicitedDirect) {
            const requesterPreview = await acrossChatIdentities(() =>
              sharedBotMessagingIdentity(deps.prisma, connection.requesterBotId),
            );
            if (requesterPreview) {
              preloadedRequesterProvider = requesterPreview.provider;
              preloadedAllowsRequesterDm = await deps.messagingDelivery.allowsUnsolicitedDirect(
                requesterPreview.provider,
              );
            }
          }
          const { updated, requesterToNotify } = await acrossChatIdentities(() =>
            deps.prisma.$transaction(async (tx) => {
              // The claim holds the connection row lock through commit, so a
              // revoke either beats it or waits — it can never interleave with
              // the confirmation write below.
              if (
                input.accept &&
                !(await crossSpaceCommunicationAllowed(
                  tx,
                  connection.requesterBotId,
                  connection.targetBotId,
                ))
              ) {
                throw new MessagingAccessDeniedError();
              }
              const { count } = await tx.agentConnection.updateMany({
                where: { id: connection.id, status: "pending" },
                data: { status: input.accept ? "approved" : "declined" },
              });
              if (count === 0) {
                // Lost a race with revoke: approval must never overwrite it.
                throw new MessagingResourceNotFoundError();
              }
              const row = await tx.agentConnection.findUniqueOrThrow({
                where: { id: connection.id },
              });
              if (!input.accept) return { updated: row, requesterToNotify: null };
              // Parity with the text-command path: the requester hears about it.
              const requesterIdentity = await sharedBotMessagingIdentity(
                tx,
                connection.requesterBotId,
              );
              if (!requesterIdentity) return { updated: row, requesterToNotify: null };
              const delivery = deps.messagingDelivery;
              if (!delivery) return { updated: row, requesterToNotify: null };
              const allowsDm =
                requesterIdentity.provider === preloadedRequesterProvider
                  ? preloadedAllowsRequesterDm
                  : (await delivery.allowsUnsolicitedDirect?.(requesterIdentity.provider)) !==
                    false;
              if (!allowsDm) {
                return { updated: row, requesterToNotify: null };
              }
              // A re-approved pair starts a fresh cycle; the stale row would swallow the
              // new confirmation.
              await delivery.recordIn(
                tx,
                { identityId: requesterIdentity.id },
                [
                  {
                    idempotencyKey: `command:connected:${connection.id}`,
                    kind: "dm",
                    identityId: requesterIdentity.id,
                    body: "Your connection request was accepted. Your agents can now message each other.",
                  },
                ],
                { replace: true },
              );
              return { updated: row, requesterToNotify: requesterIdentity.id };
            }),
          );
          if (requesterToNotify)
            await deps.messagingDelivery?.send([{ identityId: requesterToNotify }]);
          return messagingConnectionDto(deps.prisma, myBotIds, updated);
        }),
        revoke: authed.messaging.connections.revoke.handler(async ({ context, input }) => {
          const botIds = await ownLinkedBotIds(deps.prisma, context.actor.userId);
          const connection = botIds.length
            ? await deps.prisma.agentConnection.findFirst({
                where: {
                  id: input.connectionId,
                  OR: [{ requesterBotId: { in: botIds } }, { targetBotId: { in: botIds } }],
                },
              })
            : null;
          if (!connection) throw new MessagingResourceNotFoundError();
          // Claim + invite cancel in one transaction. The status update holds
          // the connection row lock through commit, so a concurrent reconnect
          // (FOR UPDATE) waits until both the revoke and the invite delete
          // finish — otherwise it could reopen and create a fresh invite that
          // a post-commit deleteMany would then wipe while leaving the row
          // pending with no approval prompt.
          await acrossChatIdentities(() =>
            deps.prisma.$transaction(async (tx) => {
              const { count } = await tx.agentConnection.updateMany({
                where: { id: connection.id, status: connection.status },
                data: { status: "revoked" },
              });
              if (count === 0) throw new MessagingResourceNotFoundError();
              // Cancel undelivered invites, including one a sender already claimed.
              // Connect-invite delivery holds this connection row FOR UPDATE through
              // the send, so revoke either waits until the DM is sent or deletes the
              // row before the send starts.
              await tx.messagingOutbound.deleteMany({
                where: {
                  idempotencyKey: `connect:${connection.requesterBotId}:${connection.targetBotId}`,
                  OR: [
                    { status: { in: ["pending", "retry"] } },
                    { status: "sent", providerHandle: null },
                  ],
                },
              });
            }),
          );
          return { ok: true as const };
        }),
      },
      personal: {
        list: authed.messaging.personal.list.handler(async ({ context }) => {
          if (!deps.personalLinq) return { available: false, connections: [] };
          return {
            available: true,
            connections: await deps.personalLinq.list(context.actor),
          };
        }),
        prepare: authed.messaging.personal.prepare.handler(async ({ input }) => {
          if (!deps.personalLinq) throw new MessagingFeatureUnavailableError();
          return deps.personalLinq.prepare(input.provider);
        }),
        save: authed.messaging.personal.save.handler(async ({ context, input }) => {
          if (!deps.personalLinq) throw new MessagingFeatureUnavailableError();
          return deps.personalLinq.save(context.actor, input);
        }),
        remove: authed.messaging.personal.remove.handler(async ({ context, input }) => {
          if (!deps.personalLinq) throw new MessagingFeatureUnavailableError();
          await deps.personalLinq.remove(context.actor, input.id);
          return { ok: true as const };
        }),
      },
      deployment: {
        list: authed.messaging.deployment.list.handler(async ({ context }) => {
          await requireMessagingAccess(deps, context.actor.userId);
          if (!deps.deploymentMessagingSettings) return { available: false, providers: [] };
          const workspaceProvider = deps.messagingInstallations?.provider.provider;
          const [loaded, activeProviders] = await Promise.all([
            deps.deploymentMessagingSettings.loadAll(),
            deps.messaging?.resolveProviders?.() ??
              Promise.resolve(deps.messaging?.providers ?? []),
          ]);
          const active = new Set(activeProviders);
          const providers = deps.deploymentMessagingSettings
            .providers()
            .filter((provider) => provider !== workspaceProvider)
            .map((provider) => {
              const entry = loaded.get(provider);
              const webhookUrl = deploymentWebhookUrl(deps.messagingWebhookOrigin, provider);
              const descriptor = deploymentMessagingDescriptor(
                provider,
                entry && entry.state !== "absent" ? entry.summary.details : undefined,
              );
              if (entry && entry.state !== "absent") {
                return {
                  provider,
                  ...descriptor,
                  configured: true,
                  enabled: entry.state === "enabled",
                  source: "database" as const,
                  ...(entry.summary.address ? { address: entry.summary.address } : {}),
                  webhookUrl,
                };
              }
              if (active.has(provider)) {
                return {
                  provider,
                  ...descriptor,
                  configured: true,
                  enabled: true,
                  source: "environment" as const,
                  webhookUrl,
                };
              }
              return {
                provider,
                ...descriptor,
                configured: false,
                enabled: false,
                source: "none" as const,
                webhookUrl,
              };
            });
          return { available: true, providers };
        }),
        save: authed.messaging.deployment.save.handler(async ({ context, input }) => {
          await requireMessagingAccess(deps, context.actor.userId);
          if (!deps.deploymentMessagingSettings) throw new MessagingFeatureUnavailableError();
          if (
            !deps.deploymentMessagingSettings.has(input.provider) ||
            input.provider === deps.messagingInstallations?.provider.provider
          ) {
            throw new ClientError("BAD_REQUEST", "Unknown messaging provider");
          }
          const adapterCtx = createAdapterContext(
            context.actor,
            `deployment-messaging:save:${input.provider}`,
            context.actor.userId,
          );
          const existing = await deps.deploymentMessagingSettings.load(input.provider);
          const mergedConfig = {
            ...(existing.state !== "absent" ? existing.config : {}),
            ...input.config,
            provider: input.provider,
          };
          let summary: Awaited<ReturnType<typeof deps.deploymentMessagingSettings.save>>;
          try {
            summary = await deps.deploymentMessagingSettings.save(
              input.provider,
              mergedConfig,
              adapterCtx,
              deps.jobs,
            );
          } catch (error) {
            if (error instanceof ZodError) {
              throw new ClientError(
                "BAD_REQUEST",
                error.issues[0]?.message ?? "Invalid messaging configuration",
              );
            }
            throw error;
          }
          await deps.messaging?.resolveProviders?.();
          return {
            provider: summary.provider,
            ...deploymentMessagingDescriptor(summary.provider, summary.details),
            configured: true,
            enabled: summary.enabled,
            source: "database" as const,
            ...(summary.address ? { address: summary.address } : {}),
            webhookUrl: deploymentWebhookUrl(deps.messagingWebhookOrigin, summary.provider),
          };
        }),
        setEnabled: authed.messaging.deployment.setEnabled.handler(async ({ context, input }) => {
          await requireMessagingAccess(deps, context.actor.userId);
          if (!deps.deploymentMessagingSettings) throw new MessagingFeatureUnavailableError();
          if (input.provider === deps.messagingInstallations?.provider.provider) {
            throw new ClientError("BAD_REQUEST", "Unknown messaging provider");
          }
          const adapterCtx = createAdapterContext(
            context.actor,
            `deployment-messaging:toggle:${input.provider}`,
            context.actor.userId,
          );
          const { summary } = await deps.deploymentMessagingSettings.setEnabled(
            input.provider,
            input.enabled,
            adapterCtx,
            deps.jobs,
          );
          await deps.messaging?.resolveProviders?.();
          return {
            provider: summary.provider,
            ...deploymentMessagingDescriptor(summary.provider, summary.details),
            configured: true,
            enabled: summary.enabled,
            source: "database" as const,
            ...(summary.address ? { address: summary.address } : {}),
            webhookUrl: deploymentWebhookUrl(deps.messagingWebhookOrigin, summary.provider),
          };
        }),
        remove: authed.messaging.deployment.remove.handler(async ({ context, input }) => {
          await requireMessagingAccess(deps, context.actor.userId);
          if (!deps.deploymentMessagingSettings) throw new MessagingFeatureUnavailableError();
          if (input.provider === deps.messagingInstallations?.provider.provider) {
            throw new ClientError("BAD_REQUEST", "Unknown messaging provider");
          }
          await deps.deploymentMessagingSettings.remove(input.provider, deps.jobs);
          await deps.messaging?.resolveProviders?.();
          return { ok: true as const };
        }),
      },
    },
  };
}

function deploymentWebhookUrl(origin: string | undefined, provider: string): string {
  const path = `/api/v1/messaging/webhook/${provider}`;
  if (!origin) return path;
  return new URL(path, origin).toString();
}

const ACTIVE_CHANNEL_MEMBERS = {
  where: { status: { in: ["invited", "approved"] } },
  select: { id: true },
};

type MessagingIdentityRecord = {
  id: string;
  botId: string;
};

/** Every linked chat app counts: channels and connections span identities. */
async function messagingIdentitiesFor(
  prisma: PrismaClient,
  userId: string,
): Promise<MessagingIdentityRecord[]> {
  return acrossChatIdentities(() =>
    prisma.messagingIdentity.findMany({
      where: { userId },
      orderBy: { createdAt: "asc" },
      select: { id: true, botId: true },
    }),
  );
}

/** An agent connection joins bots, so a member's link to someone else's bot counts for none. */
async function ownLinkedBotIds(prisma: PrismaClient, userId: string): Promise<string[]> {
  const identities = await messagingIdentitiesFor(prisma, userId);
  const bots = await acrossChatIdentities(() =>
    prisma.bot.findMany({
      where: { id: { in: identities.map((identity) => identity.botId) }, userId },
      select: { id: true },
    }),
  );
  return bots.map((bot) => bot.id);
}

/**
 * Chat identities belong to the account, linked to bots in any of its Spaces, and an
 * agent connection joins two accounts' bots. Every query run through this names the
 * actor's own identities or bots, or a peer the actor is connected to.
 */
function acrossChatIdentities<T>(fn: () => Promise<T>): Promise<T> {
  return runAsSystem("the account's chat identities and agent connections across Spaces", fn);
}

async function messagingIdentityDto(
  prisma: PrismaClient,
  userId: string,
  identity: {
    id: string;
    provider: string;
    address: string;
    displayName: string | null;
    botId: string;
    installationId: string | null;
    spaceId: string;
  },
) {
  const bot = await acrossChatIdentities(async () => {
    if (
      typeof prisma.bot?.findFirst === "function" &&
      !(await canViewBot(prisma, { spaceId: identity.spaceId, userId }, identity.botId))
    ) {
      return null;
    }
    return prisma.bot.findUnique({
      where: { id: identity.botId },
      select: { name: true },
    });
  });
  return {
    id: identity.id,
    provider: identity.provider,
    address: identity.address,
    ...(identity.displayName && { displayName: identity.displayName }),
    botId: identity.botId,
    botName: bot?.name ?? "",
    ...(identity.installationId && { workspaceSpaceId: identity.spaceId }),
  };
}

function messagingChannelDto(membership: {
  id: string;
  channelId: string;
  // Never null here: every membership reaching this DTO was matched by one of
  // the caller's identity ids.
  identityId: string | null;
  status: string;
  channel: { provider: string; name: string | null; members: Array<{ id: string }> };
}) {
  return {
    id: membership.id,
    channelId: membership.channelId,
    identityId: membership.identityId!,
    provider: membership.channel.provider,
    name: membership.channel.name,
    status: membership.status as "invited" | "approved" | "declined" | "left",
    memberCount: membership.channel.members.length,
  };
}

async function messagingConnectionDto(
  prisma: PrismaClient,
  myBotIds: ReadonlySet<string>,
  connection: {
    id: string;
    requesterBotId: string;
    targetBotId: string;
    status: string;
  },
) {
  const incoming = myBotIds.has(connection.targetBotId);
  const botId = incoming ? connection.targetBotId : connection.requesterBotId;
  // The target's identity stays opaque until they approve (mirrors connect_agent).
  if (!incoming && connection.status !== "approved") {
    return {
      id: connection.id,
      botId,
      peerBotName: "agent",
      peerOwnerLabel: "owner",
      status: connection.status as "pending" | "approved" | "declined" | "revoked",
      incoming,
    };
  }
  const peerBotId = incoming ? connection.requesterBotId : connection.targetBotId;
  const [peerBot, peerIdentity] = await acrossChatIdentities(() =>
    Promise.all([
      prisma.bot.findUnique({ where: { id: peerBotId }, select: { name: true } }),
      sharedBotMessagingIdentity(prisma, peerBotId),
    ]),
  );
  const peerOwner = peerIdentity
    ? await prisma.user.findUnique({
        where: { id: peerIdentity.userId },
        select: { name: true },
      })
    : null;
  return {
    id: connection.id,
    botId,
    peerBotName: peerBot?.name ?? "",
    peerOwnerLabel: displayName(peerOwner?.name, "").split(/\s+/)[0] ?? "",
    status: connection.status as "pending" | "approved" | "declined" | "revoked",
    incoming,
  };
}
