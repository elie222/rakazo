import type { Actor, MessageBlock } from "@rakazo/contracts";
import { ClientError, QUEUE_HOLDING_RUN_STATUSES } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  changeMessageBlocks,
  HOLDS_CHAT,
  IsolationError,
  otherMembersRuns,
  personalOrOrganizationItemIn,
  readMessageBlocks,
  storedMessageBlocks,
  withTransactionRetry,
} from "@rakazo/db";
import { requireBotThread } from "../bots/bot-thread.js";
import { mcpConnectedPrompt } from "../bots/hidden-turns.prompt.js";
import { queueConnectionFollowUp } from "./connection-follow-up.js";

export type McpApprovalDeps = {
  prisma: PrismaClient;
  events: ThreadEvents;
};

export type McpApprovalResolution = {
  botId: string;
  serverId: string;
  status: "connected" | "dismissed";
  /** The chat whose cards should resolve; defaults to the bot's own thread. */
  threadId?: string;
  /** The card's own message in that chat, when the decision came from one. */
  messageId?: string;
};

export type McpApprovalDecision = {
  /** Whether this decision may create the bot's assignment. */
  assign: boolean;
  /** Whether it closed an open card, rather than repeating a decision. */
  resolved: boolean;
};

export type ThreadSeq = {
  threadId: string;
  seq: number;
};

/** A card a member's run posted is answered by that member, even for an organization's server. */
export class McpCardOfAnotherMemberError extends ClientError {
  constructor() {
    super("FORBIDDEN", "Only the person who asked can answer this card.");
  }
}

type ApprovalBlock = Extract<MessageBlock, { kind: "mcp_approval" }>;

function isApproval(block: MessageBlock, serverId: string): block is ApprovalBlock {
  return block.kind === "mcp_approval" && block.serverId === serverId;
}

function isOpen(block: ApprovalBlock): boolean {
  return block.status !== "connected" && block.status !== "dismissed";
}

async function threadsForDecision(
  deps: McpApprovalDeps,
  actor: Actor,
  input: Pick<McpApprovalResolution, "serverId" | "botId" | "threadId">,
): Promise<ApprovalThread[]> {
  // Threads are shared by the space, but a card is about a server the member can use:
  // their own or their organization's.
  const server = await deps.prisma.mcpServer.findFirst({
    where: { id: input.serverId, ...personalOrOrganizationItemIn(actor) },
    select: { id: true },
  });
  if (!server) return [];
  if (!input.threadId) return threadsForBot(deps.prisma, actor, input.botId);
  const member = await deps.prisma.thread.findMany({
    where: {
      id: input.threadId,
      spaceId: actor.spaceId,
      OR: [
        { botId: input.botId },
        { memberBotId: input.botId, memberUserId: actor.userId },
        { group: { members: { some: { botId: input.botId } } } },
      ],
    },
    select: { id: true, botId: true },
  });
  if (member.length > 0) return member;
  // A bot removed from a group leaves its card behind. The bot still has to
  // belong to this space; the fallback never opens another bot's direct chat.
  try {
    await requireBotThread(deps, actor, input.botId);
  } catch (error) {
    if (error instanceof IsolationError) return [];
    throw error;
  }
  return deps.prisma.thread.findMany({
    where: {
      id: input.threadId,
      spaceId: actor.spaceId,
      groupId: { not: null },
    },
    select: { id: true, botId: true },
  });
}

type ApprovalThread = { id: string; botId: string | null };

async function threadsForBot(
  db: Prisma.TransactionClient | PrismaClient,
  actor: Actor,
  botId: string,
): Promise<ApprovalThread[]> {
  return db.thread.findMany({
    where: {
      spaceId: actor.spaceId,
      OR: [
        { botId },
        { memberBotId: botId, memberUserId: actor.userId },
        { groupId: { not: null }, messages: { some: { botId } } },
      ],
    },
    select: { id: true, botId: true },
  });
}

async function rewriteCards(
  tx: Prisma.TransactionClient,
  actor: Actor,
  threads: ApprovalThread[],
  input: { botId?: string; serverId: string; status: ApprovalBlock["status"] },
  selectable: (block: ApprovalBlock) => boolean,
): Promise<{
  seqs: ThreadSeq[];
  flipped: number;
  dismissed: boolean;
  connected: boolean;
  othersOpenCards: boolean;
}> {
  const seqs: ThreadSeq[] = [];
  let flipped = 0;
  let othersOpenCards = false;
  let dismissed = false;
  let connected = false;
  for (const thread of threads) {
    const messages = await tx.message.findMany({
      where: { threadId: thread.id, blocks: { array_contains: [{ kind: "mcp_approval" }] } },
      select: { id: true, threadId: true, botId: true, runId: true, blocks: true },
      orderBy: { createdAt: "desc" },
    });
    const others = await otherMembersRuns(tx, thread.id, actor.userId, messages);
    for (const message of messages) {
      if (message.botId && message.botId !== input.botId) continue;
      const { blocks, intact } = readMessageBlocks(message);
      if (message.runId && others.has(message.runId)) {
        if (
          !intact ||
          blocks.some((block) => isApproval(block, input.serverId) && selectable(block))
        )
          othersOpenCards = true;
        continue;
      }
      const matching = blocks.filter((block): block is ApprovalBlock =>
        isApproval(block, input.serverId),
      );
      if (matching.length === 0) continue;
      for (const block of matching) {
        if (block.status === "dismissed") dismissed = true;
        else if (block.status === "connected") connected = true;
      }
      if (!matching.some(selectable)) continue;
      const next = changeMessageBlocks(message, (block) =>
        isApproval(block, input.serverId) && selectable(block)
          ? { ...block, status: input.status }
          : block,
      );
      if (!next) continue;
      await tx.message.update({ where: { id: message.id }, data: { blocks: next.stored } });
      flipped += 1;
      const eventBotId = message.botId ?? thread.botId ?? input.botId;
      if (!eventBotId) continue;
      const event = await appendEventInTransaction(tx, {
        spaceId: actor.spaceId,
        threadId: thread.id,
        botId: eventBotId,
        type: "thread.message.updated",
        payload: { messageId: message.id, role: "bot", blocks: next.blocks },
      });
      seqs.push({ threadId: thread.id, seq: event.seq });
    }
  }
  return { seqs, flipped, dismissed, connected, othersOpenCards };
}

/** The card a decision was made on: another member's is refused, and one already answered is
    returned so a repeat changes nothing. */
async function clickedCard(
  tx: Prisma.TransactionClient,
  actor: Actor,
  threads: ApprovalThread[],
  input: { botId: string; serverId: string; messageId: string },
): Promise<{ open: boolean; status: ApprovalBlock["status"] }> {
  const message = await tx.message.findFirst({
    where: { id: input.messageId, threadId: { in: threads.map((thread) => thread.id) } },
    select: { id: true, threadId: true, botId: true, runId: true, blocks: true },
  });
  const cards = message
    ? storedMessageBlocks(message).filter((block): block is ApprovalBlock =>
        isApproval(block, input.serverId),
      )
    : [];
  const card = cards.find(isOpen) ?? cards[0];
  if (!message || !card || (message.botId && message.botId !== input.botId))
    throw new IsolationError();
  const others = await otherMembersRuns(tx, message.threadId, actor.userId, [message]);
  if (message.runId && others.has(message.runId)) throw new McpCardOfAnotherMemberError();
  return { open: isOpen(card), status: card.status };
}

export async function checkMcpSignInCard(
  deps: McpApprovalDeps,
  actor: Actor,
  input: { serverId: string; botId: string; threadId: string; messageId: string },
): Promise<void> {
  const threads = await threadsForDecision(deps, actor, input);
  await clickedCard(deps.prisma, actor, threads, input);
}

/** Flip every open mcp_approval card for this server. The read, the writes,
    and `effect` share one serializable transaction. A card decision (one that
    passes threadId) sees `assign: false` when a dismissal already won, so that
    race does not create an assignment. Settings approval omits threadId and
    still assigns. A card decision leaves cards another member's run posted as
    they are, so `resolved` never starts a run for someone else's request;
    Settings approval connects the caller's cards across chats. A decision that
    names its card is refused on another member's; one from an older client,
    without the card, is refused when only such a card is open. */
export async function resolveMcpApprovalCards<T>(
  deps: McpApprovalDeps,
  actor: Actor,
  input: McpApprovalResolution,
  effect?: (tx: Prisma.TransactionClient, decision: McpApprovalDecision) => Promise<T>,
): Promise<T | undefined> {
  const settingsApproval =
    input.status === "connected" && input.threadId === undefined && input.messageId === undefined;
  const threads = await threadsForDecision(deps, actor, input);
  const committed = await withTransactionRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        const selectable = settingsApproval
          ? (block: ApprovalBlock) => block.status !== "connected"
          : isOpen;
        const clicked =
          input.messageId !== undefined
            ? await clickedCard(tx, actor, threads, { ...input, messageId: input.messageId })
            : undefined;
        // A repeat on an answered card changes nothing, even if other copies are still open.
        const painted =
          clicked && !clicked.open
            ? {
                seqs: [],
                flipped: 0,
                dismissed: clicked.status === "dismissed",
                connected: clicked.status === "connected",
                othersOpenCards: false,
              }
            : await rewriteCards(tx, actor, threads, input, selectable);
        const dismissalWon =
          !settingsApproval && painted.flipped === 0 && !painted.connected && painted.dismissed;
        // The open card here is another member's: answering it is theirs, so nothing is saved
        // and the card stays open rather than looking answered to this member. An answered
        // card of their own makes this a repeat, which still succeeds.
        if (
          !settingsApproval &&
          painted.othersOpenCards &&
          painted.flipped === 0 &&
          !painted.dismissed &&
          !painted.connected
        )
          throw new McpCardOfAnotherMemberError();
        const assign = !dismissalWon;
        const resolved = painted.flipped > 0;
        const value = effect ? await effect(tx, { assign, resolved }) : undefined;
        return { seqs: painted.seqs, value };
      },
      { isolationLevel: "Serializable" },
    ),
  );
  for (const event of committed.seqs) await deps.events.notify(event.threadId, event.seq);
  return committed.value;
}

/** Leaves the server with `botIds` alone among the member's active bots, reopening the cards
 * of any bot that loses it. Returns those cards' events to send once the write commits. */
export async function chooseMcpServerBots(
  tx: Prisma.TransactionClient,
  actor: Actor,
  serverId: string,
  botIds: string[],
  deps: McpApprovalDeps,
) {
  const owner = { spaceId: actor.spaceId, userId: actor.userId };
  const requested = [...new Set(botIds)];
  // Any bot in the Space can use the member's own servers, as assignments.replace allows.
  const bots = await tx.bot.findMany({
    where: { spaceId: owner.spaceId, id: { in: requested } },
    select: { id: true, archivedAt: true },
  });
  if (bots.length !== requested.length) throw new IsolationError();
  // A bot archived since the choice was loaded is no longer offered, so it gains nothing.
  const chosen = bots.filter((bot) => !bot.archivedAt).map((bot) => bot.id);
  // Archived bots are not offered to choose from, so their assignments stay for a restore.
  const previous = await tx.botMcpServer.findMany({
    where: { ...owner, serverId, bot: { archivedAt: null } },
    select: { botId: true },
  });
  // A bot named in the choice is never removed, even one restored since the read above.
  const removed = previous.map((row) => row.botId).filter((botId) => !requested.includes(botId));
  await tx.botMcpServer.deleteMany({ where: { ...owner, serverId, botId: { in: removed } } });
  await tx.botMcpServer.createMany({
    data: chosen.map((botId) => ({ ...owner, botId, serverId })),
    skipDuplicates: true,
  });
  return (
    await Promise.all(
      removed.map((botId) =>
        revertConnectedMcpApprovals(deps, actor, { botId, serverId, status: "pending" }, tx),
      ),
    )
  ).flat();
}

/** A removed assignment must not leave its card saying the server is connected.
    Pass `tx` to commit the repaint with the assignment change; otherwise this
    notifies after its own transaction. */
export async function revertConnectedMcpApprovals(
  deps: McpApprovalDeps,
  actor: Actor,
  input: { botId: string; serverId: string; status: "pending" | "dismissed" },
  tx?: Prisma.TransactionClient,
): Promise<ThreadSeq[]> {
  const selectable = (block: ApprovalBlock) =>
    input.status === "dismissed" ? block.status !== "dismissed" : block.status === "connected";
  const paint = (client: Prisma.TransactionClient, threads: ApprovalThread[]) =>
    rewriteCards(client, actor, threads, input, selectable).then((painted) => painted.seqs);
  if (tx) return paint(tx, await threadsForBot(tx, actor, input.botId));
  const threads = await threadsForBot(deps.prisma, actor, input.botId);
  const seqs = await withTransactionRetry(() =>
    deps.prisma.$transaction((client) => paint(client, threads), {
      isolationLevel: "Serializable",
    }),
  );
  for (const event of seqs) await deps.events.notify(event.threadId, event.seq);
  return seqs;
}

/** Approving a card in a chat is the user's turn: queue a hidden-prompt run (like
    a call's hang-up) so the bot carries on with the server's tools instead of
    waiting for another message. Skipped while the bot is busy in that chat, no
    longer in it, or archived along with the chat. Returns the run to enqueue. */
export async function queueMcpConnectedRun(
  tx: Prisma.TransactionClient,
  actor: Actor,
  input: { botId: string; serverId: string; threadId: string },
): Promise<string | null> {
  const thread = await tx.thread.findFirst({
    where: {
      id: input.threadId,
      spaceId: actor.spaceId,
      OR: [
        { botId: input.botId },
        { memberBotId: input.botId, memberUserId: actor.userId },
        { group: { archivedAt: null, members: { some: { botId: input.botId } } } },
      ],
    },
    select: { id: true },
  });
  if (!thread) return null;
  const [bot, busy, server] = await Promise.all([
    tx.bot.findFirst({
      where: { id: input.botId, spaceId: actor.spaceId, archivedAt: null },
      select: { id: true },
    }),
    tx.run.findFirst({
      where: {
        threadId: thread.id,
        botId: input.botId,
        status: { in: [...QUEUE_HOLDING_RUN_STATUSES] },
        ...HOLDS_CHAT,
      },
      select: { id: true },
    }),
    tx.mcpServer.findFirst({
      where: { id: input.serverId, ...personalOrOrganizationItemIn(actor) },
      select: { name: true },
    }),
  ]);
  if (!bot || busy || !server) return null;
  return queueConnectionFollowUp(tx, actor, {
    botId: input.botId,
    threadId: thread.id,
    prompt: mcpConnectedPrompt(server.name),
    trigger: "user",
  });
}
