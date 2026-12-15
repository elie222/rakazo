import { randomBytes } from "node:crypto";
import type {
  MessagingInstallation,
  MessagingInstallationStore,
  MessagingInstallProvider,
  SecretStore,
} from "@rakazo/adapter-kit";
import { MessagingInstallRefusedError } from "@rakazo/adapter-kit";
import type { Actor, MessagingInstallationSummary } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { IsolationError, isUniqueViolation, runAsSystem } from "@rakazo/db";
import { credentialDigest } from "../secrets/credential-digest.js";
import type { SecretCleanup, SecretCleanupDeps } from "../secrets/secret-cleanup.js";
import {
  cleanUpUnsavedSecret,
  finishSecretCleanup,
  recordSecretCleanup,
  savedSecretIn,
} from "../secrets/secret-cleanup.js";
import { installationSenderAddress } from "./installed-messaging-surface.js";

type BotChoice = { id: string; name: string; spaceName?: string };

/** The user's own active bots in spaces they still belong to that are neither paused nor being deleted. */
function ownBotsWhere(userId: string) {
  return {
    userId,
    archivedAt: null,
    space: { pausedAt: null, deletingAt: null, memberships: { some: { userId } } },
  } satisfies Prisma.BotWhereInput;
}

/** OAuth state is short-lived, single-use and tied to a user, space and bot. */
export class MessagingInstallations implements MessagingInstallationStore {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly secrets: SecretStore,
    readonly provider: MessagingInstallProvider,
    private readonly cleanupJobs: SecretCleanupDeps["jobs"],
  ) {}

  private get cleanup(): SecretCleanupDeps {
    return { prisma: this.prisma, secrets: this.secrets, jobs: this.cleanupJobs };
  }

  /**
   * A workspace answers as any of the user's own bots, in any Space they belong to; without a
   * choice, as their first bot in the current Space.
   */
  async start(actor: Actor, botId?: string): Promise<string> {
    const bot = botId
      ? await runAsSystem("resolve chosen messaging bot", () =>
          this.prisma.bot.findFirst({
            where: { id: botId, ...ownBotsWhere(actor.userId) },
            select: { id: true, spaceId: true },
          }),
        )
      : await this.defaultBot(actor);
    if (!bot) throw new IsolationError("Bot not found");
    const state = randomBytes(32).toString("base64url");
    await runAsSystem("start messaging workspace installation", async () => {
      await this.prisma.messagingInstallSession.deleteMany({
        where: { userId: actor.userId, expiresAt: { lt: new Date() } },
      });
      await this.prisma.messagingInstallSession.create({
        data: {
          id: credentialDigest(state),
          provider: this.provider.provider,
          spaceId: bot.spaceId,
          userId: actor.userId,
          botId: bot.id,
          expiresAt: new Date(Date.now() + 10 * 60_000),
        },
      });
    });
    return this.provider.authorizeUrl(state);
  }

  private defaultBot(actor: Actor) {
    return runAsSystem("resolve default messaging bot", () =>
      this.prisma.bot.findFirst({
        where: { spaceId: actor.spaceId, userId: actor.userId, archivedAt: null },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, spaceId: true },
      }),
    );
  }

  /** Only the user who started it may finish, so a forwarded authorize link cannot attach their workspace. */
  async complete(actor: Actor, state: string, code: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(state) || !code || code.length > 4096)
      throw new MessagingInstallRefusedError("Invalid authorization");
    await runAsSystem("complete messaging workspace installation", async () => {
      const session = await this.prisma.messagingInstallSession.findUnique({
        where: { id: credentialDigest(state) },
      });
      if (
        !session ||
        session.userId !== actor.userId ||
        session.provider !== this.provider.provider ||
        session.expiresAt <= new Date()
      )
        throw new MessagingInstallRefusedError("Authorization expired");
      const claimed = await this.prisma.messagingInstallSession.deleteMany({
        where: { id: session.id, expiresAt: { gt: new Date() } },
      });
      if (claimed.count !== 1) throw new MessagingInstallRefusedError("Authorization expired");
      // Membership, bot ownership and the space's pause or deletion can change while Slack is authorizing.
      const bot = await this.prisma.bot.findFirst({
        where: { id: session.botId, spaceId: session.spaceId, ...ownBotsWhere(session.userId) },
      });
      const member = await this.prisma.spaceMember.findFirst({
        where: { spaceId: session.spaceId, userId: session.userId },
      });
      if (!bot || !member)
        throw new MessagingInstallRefusedError("Installation owner is no longer available");
      const external = await this.provider.exchange(code);
      const where = {
        provider_workspaceId: { provider: session.provider, workspaceId: external.workspaceId },
      };
      const existing = await this.prisma.messagingInstallation.findUnique({ where });
      // The owner reconnecting from the same space may pick another bot: the workspace moves to it.
      if (
        existing &&
        (existing.spaceId !== session.spaceId || existing.userId !== session.userId)
      ) {
        throw new MessagingInstallRefusedError("Workspace is already connected");
      }
      const id = existing?.id ?? randomBytes(16).toString("hex");
      const ownerAddress = external.ownerId
        ? installationSenderAddress(external.workspaceId, external.ownerId)
        : null;
      const previousCiphertext = existing?.ciphertext;
      const sealed = await this.secrets.put(
        external.credential,
        {
          operationId: id,
          traceId: id,
          spaceId: session.spaceId,
          userId: session.userId,
          signal: AbortSignal.timeout(10_000),
        },
        { recordId: id },
      );
      const replaced =
        previousCiphertext && previousCiphertext !== sealed.ciphertext
          ? credential(id, previousCiphertext)
          : undefined;
      try {
        if (existing) {
          const previousBotId = existing.botId;
          await this.prisma.$transaction(async (tx) => {
            // Compare owner and previous ciphertext: disconnect/reinstall must not be undone.
            const updated = await tx.messagingInstallation.updateMany({
              where: {
                id,
                spaceId: session.spaceId,
                userId: session.userId,
                botId: previousBotId,
                ciphertext: previousCiphertext,
              },
              data: {
                ciphertext: sealed.ciphertext,
                workspaceName: external.workspaceName,
                ownerAddress,
                botId: session.botId,
              },
            });
            if (updated.count !== 1)
              throw new MessagingInstallRefusedError("Workspace connection changed; try again");
            await moveChannels(tx, existing, previousBotId, session.botId);
            await savedSecretIn(this.cleanup, tx, sealed.ciphertext);
            if (replaced) await recordSecretCleanup(this.cleanup, tx, replaced);
          });
        } else {
          // The unique workspace key prevents concurrent installs claiming two tenants.
          await this.prisma.$transaction(async (tx) => {
            await tx.messagingInstallation.create({
              data: {
                id,
                provider: session.provider,
                workspaceId: external.workspaceId,
                workspaceName: external.workspaceName,
                spaceId: session.spaceId,
                userId: session.userId,
                botId: session.botId,
                ciphertext: sealed.ciphertext,
                ownerAddress,
              },
            });
            await savedSecretIn(this.cleanup, tx, sealed.ciphertext);
          });
        }
      } catch (error) {
        // A transport error may happen after a committed write; the cleanup spares a credential
        // the installation holds after all.
        await cleanUpUnsavedSecret(this.cleanup, credential(id, sealed.ciphertext));
        // Another space installed the same workspace first.
        if (!existing && isUniqueViolation(error))
          throw new MessagingInstallRefusedError("Workspace is already connected");
        throw error;
      }
      if (replaced) await finishSecretCleanup(this.cleanup, replaced);
    });
  }

  /**
   * A user's workspaces from every space they belong to: the connection is theirs, not the space's.
   * `bots` are the user's own bots in all those spaces, any of which a new workspace can answer as;
   * a shared space also lists teammates' bots, which a workspace never answers as.
   */
  async list(
    actor: Actor,
  ): Promise<{ installations: MessagingInstallationSummary[]; bots: BotChoice[] }> {
    return runAsSystem("list a user's messaging workspaces", async () => {
      const rows = await this.prisma.messagingInstallation.findMany({
        where: {
          provider: this.provider.provider,
          userId: actor.userId,
          space: { memberships: { some: { userId: actor.userId } } },
        },
        select: {
          id: true,
          provider: true,
          workspaceName: true,
          spaceId: true,
          botId: true,
          instantReceipt: true,
          bot: { select: { name: true } },
        },
        orderBy: { createdAt: "asc" },
      });
      const bots = await this.prisma.bot.findMany({
        where: ownBotsWhere(actor.userId),
        select: { id: true, name: true, spaceId: true, space: { select: { name: true } } },
        orderBy: [{ name: "asc" }, { id: "asc" }],
      });
      const botsIn = (spaceId: string) =>
        bots.filter((bot) => bot.spaceId === spaceId).map(({ id, name }) => ({ id, name }));
      const manySpaces = new Set(bots.map((bot) => bot.spaceId)).size > 1;
      // The current Space's bots first, the default when connecting without a choice.
      const current = (bot: { spaceId: string }) => (bot.spaceId === actor.spaceId ? 0 : 1);
      return {
        installations: rows.map(({ bot, spaceId, ...row }) => ({
          ...row,
          botName: bot.name,
          bots: botsIn(spaceId),
        })),
        bots: bots
          .toSorted((a, b) => current(a) - current(b) || a.space.name.localeCompare(b.space.name))
          .map(({ id, name, space }) => ({
            id,
            name,
            ...(manySpaces ? { spaceName: space.name } : {}),
          })),
      };
    });
  }

  /** A teammate's workspace in this space accepts the user's DM link; their own rows link directly. */
  async canLinkPersonalMessages(actor: Actor): Promise<boolean> {
    return runAsSystem("check space messaging link availability", async () => {
      const candidates = await this.prisma.messagingInstallation.findMany({
        where: {
          provider: this.provider.provider,
          spaceId: actor.spaceId,
          userId: { not: actor.userId },
          space: { memberships: { some: { userId: actor.userId } } },
        },
        select: { id: true },
      });
      for (const { id } of candidates) {
        if (await this.activeRow({ id })) return true;
      }
      return false;
    });
  }

  /**
   * Answers in a workspace as another of the owner's bots in its Space. Its channels move along,
   * history and settings kept, so the whole workspace keeps talking to one bot.
   */
  async setBot(actor: Actor, id: string, botId: string): Promise<void> {
    await runAsSystem("move a messaging workspace to another bot", async () => {
      const installation = await this.prisma.messagingInstallation.findFirst({
        where: {
          id,
          userId: actor.userId,
          space: { memberships: { some: { userId: actor.userId } } },
        },
        select: { id: true, provider: true, workspaceId: true, spaceId: true, botId: true },
      });
      if (!installation) throw new IsolationError("Workspace not found");
      const { botId: previousBotId } = installation;
      if (previousBotId === botId) return;
      const bot = await this.prisma.bot.findFirst({
        where: { id: botId, spaceId: installation.spaceId, userId: actor.userId, archivedAt: null },
        select: { id: true },
      });
      if (!bot) throw new IsolationError("Bot not found");
      await this.prisma.$transaction(async (tx) => {
        const moved = await tx.messagingInstallation.updateMany({
          where: { id, userId: actor.userId, botId: previousBotId },
          data: { botId },
        });
        if (moved.count !== 1) throw new Error("Workspace connection changed; try again");
        await moveChannels(tx, installation, previousBotId, botId);
      });
    });
  }

  async setInstantReceipt(actor: Actor, id: string, enabled: boolean): Promise<void> {
    await runAsSystem("set a messaging workspace's receipt timing", async () => {
      const updated = await this.prisma.messagingInstallation.updateMany({
        where: {
          id,
          userId: actor.userId,
          space: { memberships: { some: { userId: actor.userId } } },
        },
        data: { instantReceipt: enabled },
      });
      if (updated.count !== 1) throw new IsolationError("Workspace not found");
    });
  }

  async remove(actor: Actor, id: string): Promise<void> {
    await runAsSystem("disconnect a user's messaging workspace", async () => {
      const installation = await this.prisma.messagingInstallation.findFirst({
        where: { id, userId: actor.userId },
      });
      if (installation) await this.removeOwned(installation);
    });
  }

  async removeForBot(bot: { id: string; spaceId: string; userId: string }): Promise<void> {
    await runAsSystem("disconnect deleted bot messaging installations", async () => {
      const installations = await this.prisma.messagingInstallation.findMany({
        where: { spaceId: bot.spaceId, userId: bot.userId },
      });
      for (const installation of installations) {
        if (installation.botId === bot.id) await this.removeOwned(installation);
        // A channel answering as this bot in a workspace kept by another goes back to that
        // workspace's bot, so its settings outlive the bot.
        else await moveChannels(this.prisma, installation, bot.id, installation.botId);
      }
    });
  }

  async targets(): Promise<Array<{ id: string; botId: string; workspaceId: string }>> {
    return runAsSystem("resume installed messaging conversations", () =>
      this.prisma.messagingInstallation.findMany({
        where: { provider: this.provider.provider, bot: { archivedAt: null } },
        select: { id: true, botId: true, workspaceId: true },
      }),
    );
  }

  private async removeOwned(installation: {
    id: string;
    provider: string;
    spaceId: string;
    userId: string;
    ciphertext: string;
  }) {
    const removed = credential(installation.id, installation.ciphertext);
    await this.prisma.$transaction(async (tx) => {
      await tx.messagingIdentity.deleteMany({
        where: {
          spaceId: installation.spaceId,
          provider: installation.provider,
          dmThreadId: { startsWith: `${installation.provider}~${installation.id}:` },
        },
      });
      const result = await tx.messagingInstallation.deleteMany({
        where: {
          id: installation.id,
          spaceId: installation.spaceId,
          userId: installation.userId,
          ciphertext: installation.ciphertext,
        },
      });
      if (result.count !== 1) throw new Error("Workspace connection changed; try again");
      await recordSecretCleanup(this.cleanup, tx, removed);
    });
    await finishSecretCleanup(this.cleanup, removed);
  }

  async isActive(id: string): Promise<boolean> {
    return runAsSystem("check messaging workspace membership", async () =>
      Boolean(await this.activeRow({ id })),
    );
  }

  get(provider: string, workspaceId: string) {
    return this.load({ provider_workspaceId: { provider, workspaceId } });
  }

  async removeWorkspace(provider: string, workspaceId: string): Promise<void> {
    await runAsSystem("remove uninstalled messaging workspace", async () => {
      const installation = await this.prisma.messagingInstallation.findUnique({
        where: { provider_workspaceId: { provider, workspaceId } },
      });
      if (installation) await this.removeOwned(installation);
    });
  }

  getById(id: string) {
    return this.load({ id });
  }

  private async load(
    where: { id: string } | { provider_workspaceId: { provider: string; workspaceId: string } },
  ): Promise<MessagingInstallation | null> {
    return runAsSystem("resolve verified messaging installation", async () => {
      const row = await this.activeRow(where);
      if (!row) return null;
      const { ciphertext, ...installation } = row;
      return { ...installation, credential: await this.secrets.load(ciphertext, row.id) };
    });
  }

  private async activeRow(
    where: { id: string } | { provider_workspaceId: { provider: string; workspaceId: string } },
  ) {
    const row = await this.prisma.messagingInstallation.findUnique({ where });
    if (!row) return null;
    const [bot, member] = await Promise.all([
      this.prisma.bot.findFirst({
        where: { id: row.botId, spaceId: row.spaceId, userId: row.userId, archivedAt: null },
        select: { id: true },
      }),
      this.prisma.spaceMember.findFirst({
        where: { spaceId: row.spaceId, userId: row.userId },
        select: { id: true },
      }),
    ]);
    return bot && member ? row : null;
  }
}

/** A workspace's channels answer as the bot it answers as, history and settings kept. */
async function moveChannels(
  tx: Prisma.TransactionClient,
  installation: { id: string; provider: string; workspaceId: string },
  from: string,
  botId: string,
): Promise<void> {
  if (from === botId) return;
  await tx.externalConversation.updateMany({
    where: {
      provider: installation.provider,
      workspaceId: installation.workspaceId,
      botId: from,
      externalKey: { startsWith: `${installation.id}:` },
    },
    data: { botId },
  });
}

function credential(installationId: string, ref: string): SecretCleanup {
  return { kind: "messaging_installation", recordId: installationId, ref };
}
