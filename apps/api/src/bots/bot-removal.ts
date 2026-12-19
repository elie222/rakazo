import { createAdapterContext } from "@rakazo/adapter-kit";
import { deleteRetiredMemberComputers, destroyBot } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { createRepos, Prisma } from "@rakazo/db";
import {
  lockBotForRemoval,
  requireSpaceOwner,
  retireMemberComputers,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import type { RouterDeps } from "../router.js";

/** A bot this actor may remove: theirs or the owner's, in this space, archived included. */
export async function loadBotForRemoval(
  prisma: RouterDeps["prisma"],
  repos: ReturnType<typeof createRepos>,
  actor: Actor,
  botId: string,
) {
  const bot = await repos.getBot(actor, botId, { includeArchived: true });
  // Any member can archive; only the bot's creator or the space owner deletes for good.
  if (bot.userId !== actor.userId) await requireSpaceOwner(prisma, actor);
  return bot;
}

export function createBotRemoval(deps: RouterDeps, repos: ReturnType<typeof createRepos>) {
  const removeBot = async (
    actor: Actor,
    botId: string,
    options: Parameters<typeof destroyBot>[3],
  ) => {
    const bot = await loadBotForRemoval(deps.prisma, repos, actor, botId);
    // 在清理开始前于 Space 锁内领取删除资格；之后即使 Space 暂停或成员变化也完成删除。
    const allowed = await deps.prisma.$transaction(
      (tx) => lockBotForRemoval(tx, bot, actor),
      THREAD_LOCK_TRANSACTION_OPTIONS,
    );
    if (!allowed) return { removedGroupIds: [], alreadyRemoved: true };
    return destroyBot(
      {
        prisma: deps.prisma,
        sandbox: deps.sandbox,
        home: deps.home,
        jobs: deps.jobs,
        memoryProviders: deps.memoryProviders,
        artifacts: deps.artifacts,
        secretStore: deps.secrets,
        dataDir: deps.dataDir,
        messagingInstallations: deps.messagingInstallations,
        meetingCalendar: deps.meetingCalendar,
        ...(deps.meetings && { meetings: deps.meetings }),
      },
      bot,
      {
        operationId: "destroy",
        traceId: "destroy",
        spaceId: actor.spaceId,
        userId: actor.userId,
        botId: bot.id,
        signal: new AbortController().signal,
      },
      options,
    );
  };
  return removeBot;
}

/**
 * Back in one shared chat, each member's own computer for the bot goes, files and all. They are
 * retired in the switch's transaction with a backup job each, and deleted after it commits.
 */
export function memberComputersOnModeSwitch(
  deps: Pick<RouterDeps, "prisma" | "sandbox" | "home" | "jobs" | "dataDir">,
  actor: Actor,
  input: { botId: string; conversationMode?: string },
) {
  return async (tx: Prisma.TransactionClient) => {
    if (input.conversationMode !== "shared") return undefined;
    const computers = await retireMemberComputers(tx, deps.jobs, { memberBotId: input.botId });
    const context = createAdapterContext(actor, input.botId, "conversation-mode");
    return () => deleteRetiredMemberComputers(deps, computers, context);
  };
}
