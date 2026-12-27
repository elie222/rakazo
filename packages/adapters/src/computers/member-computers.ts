import type {
  AdapterContext,
  AgentHomeStore,
  JobPublisher,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import { memberComputerCleanupJob, memberComputerCleanupJobKey } from "@rakazo/adapter-kit";
import type { Computer, PrismaClient, RetiredMemberComputer, ThreadEvents } from "@rakazo/db";
import {
  businessChatOfRun,
  businessComputerSharedWithOthers,
  ComputerLimitError,
  ensureComputerRecord,
  isPrivateBot,
  memberComputerScopeKey,
  PrivateChatComputerOffError,
  privateMemberOfRun,
  recordComputerRunEnd,
  retiredComputerScopeKey,
  withTransactionRetry,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { removeAgentHome } from "../storage/home.js";
import { signalComputerStop } from "./computer-status-events.js";
import { sandboxKindCapabilities } from "./sandbox/sandbox-kind-capabilities.js";
import { toComputerRef } from "./screens/computer-support.js";

type MemberComputerBot = {
  id: string;
  spaceId: string;
  conversationMode?: string | null;
  computer: Computer | null;
};

/**
 * The computer this person uses with a bot. On a private bot it is their own, which no other
 * member, the Space owner or the bot's creator reaches; `create` makes it on first use, else it
 * is null until then. A computer on someone's own machine has no private copy, so it stays off.
 */
export async function memberComputerFor<T extends MemberComputerBot>(
  prisma: PrismaClient,
  bot: T,
  userId: string,
  { create = false }: { create?: boolean } = {},
): Promise<T> {
  if (!isPrivateBot(bot) || !bot.computer) return bot;
  if (sandboxKindCapabilities(bot.computer.kind).runsOnUserMachine)
    throw new PrivateChatComputerOffError();
  const computer = create
    ? await createMemberComputer(prisma, { ...bot, computer: bot.computer }, userId)
    : await prisma.computer.findUnique({
        where: { scopeKey: memberComputerScopeKey(bot.id, userId) },
      });
  return { ...bot, computer, ...("computerId" in bot && { computerId: computer?.id ?? null }) };
}

/**
 * Makes the member's computer only while the bot stays private and the person stays in its
 * Space. The shared locks hold off a switch to one shared chat, a departure and the bot's
 * removal until this commits, so the cleanup each runs afterwards finds the new computer.
 */
async function createMemberComputer(
  prisma: PrismaClient,
  bot: { id: string; spaceId: string; computer: Computer },
  userId: string,
) {
  return withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      const live = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT b.id FROM bots b
        JOIN space_members m ON m."spaceId" = b."spaceId" AND m."userId" = ${userId}
        WHERE b.id = ${bot.id} AND b."conversationMode" = 'private' AND b."archivedAt" IS NULL
        FOR SHARE OF b, m`;
      if (live.length !== 1) throw new PrivateChatComputerOffError();
      return ensureComputerRecord(tx, {
        mode: "member",
        spaceId: bot.spaceId,
        userId,
        botId: bot.id,
        kind: bot.computer.kind,
      });
    }),
  );
}

type MemberComputerCleanupDeps = {
  events?: Pick<ThreadEvents, "publishSpaceChange">;
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  dataDir?: string;
};

/**
 * Deletes one retired member computer with its machine and saved home; usage records stay. Its
 * backup job runs this too. Nobody reaches a retired computer, so its row goes last: a machine or
 * home that fails to delete keeps it for the next try, and this rejects.
 */
export async function deleteRetiredMemberComputer(
  deps: MemberComputerCleanupDeps,
  computerId: string,
  context: AdapterContext,
): Promise<void> {
  const computer = await deps.prisma.computer.findFirst({
    where: { id: computerId, scope: "member", scopeKey: retiredComputerScopeKey(computerId) },
  });
  if (!computer) return;
  if (computer.providerRef)
    await deps.sandbox.destroy(toComputerRef(computer), context, { requireRemoval: true });
  await recordComputerRunEnd(deps.prisma, computer, "deleted");
  await removeAgentHome(deps.home, computer.homeKey, deps.dataDir);
  await deps.prisma.computer.deleteMany({ where: { id: computer.id } });
  await signalComputerStop(deps.events, computer);
}

/**
 * Deletes retired member computers right after their retirement commits. Each one deleted drops
 * its backup job; a failure brings that job forward, so the queue retries with its backoff.
 */
export async function deleteRetiredMemberComputers(
  deps: MemberComputerCleanupDeps & { jobs: Pick<JobPublisher, "cancel" | "enqueue"> },
  computers: readonly RetiredMemberComputer[],
  context: AdapterContext,
): Promise<void> {
  await Promise.all(
    computers.map(async (computer) => {
      try {
        await deleteRetiredMemberComputer(deps, computer.id, context);
        await deps.jobs.cancel(memberComputerCleanupJobKey(computer.id));
      } catch (error) {
        getLogger().error("member computer cleanup", error, { "computer.id": computer.id });
        const { id: computerId, spaceId, userId } = computer;
        await bestEffort(
          "retry a member computer's cleanup",
          deps.jobs.enqueue(memberComputerCleanupJob({ spaceId, userId, computerId })),
        );
      }
    }),
  );
}

/**
 * The computer a run in a member's private chat works on: their own, made on first use. Null
 * leaves the computer off in that chat: a bot back in one shared chat, a computer on someone's
 * own machine, or a member at their computer limit.
 */
export async function privateChatComputer(
  prisma: PrismaClient,
  bot: MemberComputerBot,
  memberUserId: string,
): Promise<Computer | null> {
  if (!isPrivateBot(bot)) return null;
  try {
    return (await memberComputerFor(prisma, bot, memberUserId, { create: true })).computer;
  } catch (error) {
    if (error instanceof PrivateChatComputerOffError || error instanceof ComputerLimitError)
      return null;
    throw error;
  }
}

/**
 * The computer a run holds a lease on: its bot's, or in a member's private chat with a private
 * bot, that member's own. Null there until the member's first run makes it, and in a private
 * bot's other chats, where its shared computer is off.
 */
export async function runComputerTarget(
  prisma: PrismaClient,
  run: { id?: string; botId: string; threadId: string; sourceMessageId: string | null },
): Promise<{ computerId: string | null; computerSwitching: boolean; scope: string | null }> {
  const bot = await prisma.bot.findUniqueOrThrow({
    where: { id: run.botId },
    select: {
      id: true,
      spaceId: true,
      access: true,
      computerId: true,
      computerSwitching: true,
      conversationMode: true,
      computer: { select: { scope: true } },
    },
  });
  const botTarget = {
    computerId: bot.computerId,
    computerSwitching: bot.computerSwitching,
    scope: bot.computer?.scope ?? null,
  };
  if (!isPrivateBot(bot)) {
    const businessChat = run.id ? await businessChatOfRun(prisma, run.id) : null;
    if (
      businessChat &&
      (await businessComputerSharedWithOthers(prisma, bot, businessChat.memberUserId))
    ) {
      return { computerId: null, computerSwitching: bot.computerSwitching, scope: null };
    }
    return botTarget;
  }
  const thread = await prisma.thread.findUniqueOrThrow({
    where: { id: run.threadId },
    select: { memberUserId: true, helperBotId: true },
  });
  const member = await privateMemberOfRun(prisma, run, thread);
  if (!member) return { computerId: null, computerSwitching: bot.computerSwitching, scope: null };
  const computer = await prisma.computer.findUnique({
    where: { scopeKey: memberComputerScopeKey(run.botId, member) },
    select: { id: true, scope: true },
  });
  return {
    computerId: computer?.id ?? null,
    computerSwitching: bot.computerSwitching,
    scope: computer?.scope ?? null,
  };
}

/**
 * A bot with the chat and computer this person has with it: on a private bot, their own. For
 * work that reads the bot by id on someone's behalf, like teaching it a skill.
 */
export async function botForMember(
  prisma: Pick<PrismaClient, "bot" | "thread" | "computer">,
  botId: string,
  userId: string,
) {
  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    include: { thread: true, computer: true },
  });
  if (!bot || !isPrivateBot(bot)) return bot;
  const [thread, computer] = await Promise.all([
    prisma.thread.findUnique({
      where: { memberBotId_memberUserId: { memberBotId: botId, memberUserId: userId } },
    }),
    prisma.computer.findUnique({ where: { scopeKey: memberComputerScopeKey(botId, userId) } }),
  ]);
  return { ...bot, thread, computerId: computer?.id ?? null, computer };
}
