import type {
  AdapterContext,
  AgentHomeStore,
  JobPublisher,
  SandboxProvider,
} from "@rakazo/adapter-kit";
import { machineCleanupJob, machineCleanupJobKey } from "@rakazo/adapter-kit";
import type { Computer, Prisma, PrismaClient } from "@rakazo/db";
import {
  ComputerLimitError,
  ensureComputerRecord,
  isPrivateBot,
  memberComputerScopeKey,
  PrivateChatComputerOffError,
  privateMemberOfRun,
  recordComputerRunEnd,
  withTransactionRetry,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { removeAgentHome } from "../storage/home.js";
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

/** Long enough for the teardown after the delete to finish first, so the job finds it gone. */
const MACHINE_BACKUP_MS = 10 * 60_000;

type MemberComputerCleanupDeps = {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  home: AgentHomeStore;
  jobs: Pick<JobPublisher, "enqueueManyIn" | "cancel">;
  dataDir?: string;
};

/**
 * Deletes member computers in this transaction, with a cleanup job for each one's machine, so
 * nobody reaches them again and their machines go even if the teardown after commit fails.
 */
export async function forgetMemberComputers(
  tx: Prisma.TransactionClient,
  jobs: Pick<JobPublisher, "enqueueManyIn">,
  where: Prisma.ComputerWhereInput,
): Promise<Computer[]> {
  const computers = await tx.computer.findMany({ where: { ...where, scope: "member" } });
  if (computers.length === 0) return [];
  const at = new Date(Date.now() + MACHINE_BACKUP_MS);
  await jobs.enqueueManyIn(
    tx,
    computers.flatMap(({ kind, providerRef }) =>
      providerRef ? [machineCleanupJob({ provider: kind, machineId: providerRef }, at)] : [],
    ),
  );
  await tx.computer.deleteMany({ where: { id: { in: computers.map(({ id }) => id) } } });
  return computers;
}

/**
 * Deletes member computers with their machines and saved homes, when the member leaves, the bot
 * is deleted or it goes back to one shared chat. Usage records stay. A machine the provider
 * fails to delete is left to its cleanup job.
 */
export async function deleteMemberComputers(
  deps: MemberComputerCleanupDeps,
  owner: { botId: string } | { spaceId: string; userId: string },
  context: AdapterContext,
): Promise<void> {
  const where =
    "botId" in owner
      ? { memberBotId: owner.botId }
      : { spaceId: owner.spaceId, userId: owner.userId };
  const computers = await withTransactionRetry(() =>
    deps.prisma.$transaction((tx) => forgetMemberComputers(tx, deps.jobs, where)),
  );
  await Promise.all(computers.map((computer) => tearDownMemberComputer(deps, computer, context)));
}

export async function tearDownMemberComputer(
  deps: MemberComputerCleanupDeps,
  computer: Computer,
  context: AdapterContext,
): Promise<void> {
  await recordComputerRunEnd(deps.prisma, computer, "deleted");
  const { providerRef } = computer;
  const results = await Promise.allSettled([
    providerRef &&
      deps.sandbox
        .destroy(toComputerRef(computer), context)
        .then(() => deps.jobs.cancel(machineCleanupJobKey(computer.kind, providerRef))),
    removeAgentHome(deps.home, computer.homeKey, deps.dataDir),
  ]);
  for (const result of results)
    if (result.status === "rejected")
      getLogger().error("member computer cleanup", result.reason, { "computer.id": computer.id });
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
 * bot, that member's own. Null there until the member's first run makes it.
 */
export async function runComputerTarget(
  prisma: PrismaClient,
  run: { botId: string; threadId: string; sourceMessageId: string | null },
): Promise<{ computerId: string | null; computerSwitching: boolean; scope: string | null }> {
  const bot = await prisma.bot.findUniqueOrThrow({
    where: { id: run.botId },
    select: {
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
  if (!isPrivateBot(bot)) return botTarget;
  const thread = await prisma.thread.findUniqueOrThrow({
    where: { id: run.threadId },
    select: { memberUserId: true, helperBotId: true },
  });
  const member = await privateMemberOfRun(prisma, run, thread);
  if (!member) return botTarget;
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
