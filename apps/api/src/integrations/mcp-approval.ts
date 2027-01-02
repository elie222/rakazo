import type { Actor, MessageBlock } from "@rakazo/contracts";
import { ClientError, keysetPage, keysetTake, QUEUE_HOLDING_RUN_STATUSES } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  appendEventInTransaction,
  changeMessageBlocks,
  HOLDS_CHAT,
  IsolationError,
  lockApprovalMessages,
  lockApprovalThreads,
  lockOwner,
  lockRows,
  mcpServerIn,
  otherMembersRuns,
  otherMembersRunsInThreads,
  readMessageBlocks,
  storedMessageBlocks,
  withMcpApprovalTransaction,
} from "@rakazo/db";
import { requireBotThread } from "../bots/bot-thread.js";
import { mcpConnectedPrompt } from "../bots/hidden-turns.prompt.js";
import { queueConnectionFollowUp } from "./connection-follow-up.js";

type McpApprovalDeps = {
  prisma: PrismaClient;
  events: ThreadEvents;
};

type McpApprovalResolution = {
  botId: string;
  serverId: string;
  status: "connected" | "dismissed";
  /** The chat whose cards should resolve; defaults to the bot's own thread. */
  threadId?: string;
  /** The card's own message in that chat, when the decision came from one. */
  messageId?: string;
};

type McpApprovalDecision = {
  /** Whether this decision may create the bot's assignment. */
  assign: boolean;
  /** Whether it closed an open card, rather than repeating a decision. */
  resolved: boolean;
};

type ThreadSeq = {
  threadId: string;
  seq: number;
};

/** A card a member's run posted is answered by that member, even for an organization's server. */
class McpCardOfAnotherMemberError extends ClientError {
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

/** The bot's chats this member can answer in, side chats included. Callers add its groups. */
function botChats(actor: Actor, botId: string): Prisma.ThreadWhereInput[] {
  const chats = [{ botId }, { memberBotId: botId, memberUserId: actor.userId }];
  return [...chats, { memberUserId: actor.userId, sideChatOfMessage: { thread: { OR: chats } } }];
}

async function threadsForDecision(
  deps: McpApprovalDeps,
  actor: Actor,
  input: Pick<McpApprovalResolution, "serverId" | "botId" | "threadId">,
): Promise<ApprovalThread[]> {
  // Threads are shared by the space, but a card is about a server the member can use:
  // their own or their organization's.
  const server = await deps.prisma.mcpServer.findFirst({
    where: { id: input.serverId, ...mcpServerIn(actor) },
    select: { id: true },
  });
  if (!server) return [];
  return decisionThreads(deps, actor, input);
}

/** The chats this member can act on for the bot; unlike threadsForDecision, needs no server. */
async function decisionThreads(
  deps: McpApprovalDeps,
  actor: Actor,
  input: Pick<McpApprovalResolution, "botId" | "threadId">,
): Promise<ApprovalThread[]> {
  if (!input.threadId) return threadsForBot(deps.prisma, actor, input.botId);
  const member = await deps.prisma.thread.findMany({
    where: {
      id: input.threadId,
      spaceId: actor.spaceId,
      OR: [
        ...botChats(actor, input.botId),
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
  connectedServerId?: string,
): Promise<ApprovalThread[]> {
  return db.thread.findMany({
    where: {
      spaceId: actor.spaceId,
      ...(connectedServerId && {
        messages: {
          some: {
            blocks: {
              array_contains: [
                { kind: "mcp_approval", serverId: connectedServerId, status: "connected" },
              ],
            },
          },
        },
      }),
      OR: [...botChats(actor, botId), { groupId: { not: null }, messages: { some: { botId } } }],
    },
    select: { id: true, botId: true },
    orderBy: { id: "asc" },
  });
}

const APPROVAL_THREAD_BATCH_SIZE = 100;
const APPROVAL_MESSAGE_PAGE_SIZE = 100;

const approvalRead = {
  select: {
    id: true,
    threadId: true,
    createdAt: true,
    botId: true,
    runId: true,
    blocks: true,
  },
  orderBy: [{ threadId: "asc" }, { createdAt: "desc" }, { id: "desc" }],
} satisfies Prisma.MessageFindManyArgs;

type ApprovalMessage = Prisma.MessageGetPayload<typeof approvalRead>;
type ApprovalTarget = Pick<ApprovalMessage, "id" | "threadId" | "runId" | "botId"> & {
  thread: ApprovalThread;
};

function inspectCard(message: ApprovalMessage, thread: ApprovalThread, serverId: string) {
  const { blocks, intact } = readMessageBlocks(message);
  const matching = blocks.filter((block) => isApproval(block, serverId));
  return { message, matching, intact, thread };
}

type ApprovalPage = {
  decisions: (ReturnType<typeof inspectCard> & { otherMember: boolean })[];
  writes: ApprovalTarget[];
};

async function* approvalPages(
  tx: Prisma.TransactionClient,
  threads: ApprovalThread[],
  userId: string,
  input: { botId?: string; serverId: string; status: ApprovalBlock["status"] },
  selectable: (block: ApprovalBlock) => boolean,
) {
  for (let offset = 0; offset < threads.length; offset += APPROVAL_THREAD_BATCH_SIZE) {
    const batch = threads.slice(offset, offset + APPROVAL_THREAD_BATCH_SIZE);
    const byId = new Map(batch.map((thread) => [thread.id, thread]));
    const threadIds = [...byId.keys()];
    let after: Prisma.MessageWhereInput | undefined;
    do {
      const rawMessages = await tx.message.findMany({
        where: {
          threadId: { in: threadIds },
          blocks: { array_contains: [{ kind: "mcp_approval" }] },
          ...after,
        },
        ...approvalRead,
        take: keysetTake(APPROVAL_MESSAGE_PAGE_SIZE),
      });
      // Retention may delete the boundary message between reads in an assignment transaction.
      const { items: messages, nextCursor } = keysetPage(
        rawMessages,
        APPROVAL_MESSAGE_PAGE_SIZE,
        ({ threadId, createdAt, id }) => ({
          OR: [
            { threadId: { gt: threadId } },
            { threadId, createdAt: { lt: createdAt } },
            { threadId, createdAt, id: { lt: id } },
          ],
        }),
      );
      after = nextCursor ?? undefined;
      const candidates = messages
        .filter((message) => !message.botId || message.botId === input.botId)
        .map((message) => inspectCard(message, byId.get(message.threadId)!, input.serverId))
        .filter(({ matching, intact }) =>
          input.status === "pending" ? matching.some(selectable) : !intact || matching.length > 0,
        );
      if (!candidates.length) continue;

      const runs = await otherMembersRunsInThreads(
        tx,
        threadIds,
        userId,
        candidates.map((card) => card.message),
      );
      const otherRunThreads = new Map(runs.map((run) => [run.id, run.threadId]));
      const page: ApprovalPage = { decisions: [], writes: [] };
      for (const card of candidates) {
        const { id, threadId, botId, runId } = card.message;
        const otherMember = !!runId && otherRunThreads.get(runId) === threadId;
        if (otherMember || !card.matching.some(selectable))
          page.decisions.push({ ...card, otherMember });
        else page.writes.push({ id, threadId, botId, runId, thread: card.thread });
      }
      yield page;
    } while (after);
  }
}

async function* approvalMessages(
  tx: Prisma.TransactionClient,
  pages: AsyncIterable<ApprovalPage> | ApprovalPage[],
  serverId: string,
) {
  for await (const { decisions, writes } of pages) {
    yield* decisions;
    if (!writes.length) continue;
    const byId = new Map(writes.map((target) => [target.id, target]));
    const where = await lockApprovalMessages(tx, writes);
    const current = await tx.message.findMany({ where, ...approvalRead });
    for (const message of current) {
      const original = byId.get(message.id);
      if (
        !original ||
        message.threadId !== original.threadId ||
        message.runId !== original.runId ||
        message.botId !== original.botId
      )
        continue;
      yield { ...inspectCard(message, original.thread, serverId), otherMember: false };
    }
  }
}

async function rewriteCards(
  tx: Prisma.TransactionClient,
  actor: Actor,
  pages: AsyncIterable<ApprovalPage> | ApprovalPage[],
  input: { botId?: string; serverId: string; status: ApprovalBlock["status"]; messageId?: string },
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
  let clickedUpdated = false;
  let othersOpenCards = false;
  let dismissed = false;
  let connected = false;
  for await (const { thread, message, matching, intact, otherMember } of approvalMessages(
    tx,
    pages,
    input.serverId,
  )) {
    if (otherMember) {
      if (!intact || matching.some(selectable)) othersOpenCards = true;
      continue;
    }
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
    await tx.message.update({
      where: { id: message.id },
      data: { blocks: next.stored },
    });
    if (message.id === input.messageId) clickedUpdated = true;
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
  // Retention may prune the clicked card between validation and the locked read.
  // A surviving copy cannot authorize this click. Roll its changes back too.
  if (input.messageId !== undefined && !clickedUpdated) throw new IsolationError();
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

// Lock before reading the previous selection. A concurrent approval can create
// an assignment with no existing row to lock.
export function lockMcpAssignments(tx: Prisma.TransactionClient, actor: Actor) {
  return lockOwner(tx, actor.userId, `mcp-assignments:${actor.spaceId}`);
}

export async function lockApprovalServers(
  tx: Prisma.TransactionClient,
  actor: Actor,
  serverIds: string[],
) {
  if (!serverIds.length) return;
  const visible = await tx.mcpServer.findMany({
    where: {
      id: { in: serverIds },
      OR: [{ userId: actor.userId }, { organization: { spaces: { some: { id: actor.spaceId } } } }],
    },
    select: { id: true },
  });
  await lockRows(tx, { mcp_servers: visible.map((row) => row.id) }, { mode: "share" });
}

/** Flip every open mcp_approval card for this server. The read, the writes,
    and `effect` share one transaction. A card decision (one that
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
  let threads = await threadsForDecision(deps, actor, input);
  // A card left behind by a server the member no longer has can still be closed from the
  // card itself: dismissing writes the card, never the server.
  if (
    threads.length === 0 &&
    input.status === "dismissed" &&
    input.threadId !== undefined &&
    input.messageId !== undefined
  ) {
    threads = await decisionThreads(deps, actor, input);
  }
  const committed = await withMcpApprovalTransaction(deps.prisma, async (tx) => {
    await lockMcpAssignments(tx, actor);
    await lockApprovalServers(tx, actor, [input.serverId]);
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
        : await rewriteCards(
            tx,
            actor,
            approvalPages(tx, threads, actor.userId, input, selectable),
            input,
            selectable,
          );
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
  });
  for (const event of committed.seqs) await deps.events.notify(event.threadId, event.seq);
  if (committed.seqs.length > 0) {
    await deps.events.publishSpaceChange?.(actor.spaceId, "runs");
  }
  return committed.value;
}

export async function revertConnectedMcpApprovals(
  tx: Prisma.TransactionClient,
  actor: Actor,
  removed: { botId: string; serverId: string }[],
): Promise<ThreadSeq[]> {
  const connected = (block: ApprovalBlock) => block.status === "connected";
  const changes = [];
  const ids = new Set<string>();
  for (const assignment of removed) {
    const threads = await threadsForBot(tx, actor, assignment.botId, assignment.serverId);
    const input = { ...assignment, status: "pending" as const };
    const scan = approvalPages(tx, threads, actor.userId, input, connected);
    if (removed.length === 1) return (await rewriteCards(tx, actor, scan, input, connected)).seqs;
    // Retain only writable IDs across pages, never the message bodies.
    const pages: ApprovalPage[] = [];
    for await (const { writes } of scan) {
      if (!writes.length) continue;
      for (const target of writes) ids.add(target.threadId);
      pages.push({ writes, decisions: [] });
    }
    changes.push({ input, pages });
  }
  // Take the union before two servers can visit shared chats in opposite orders.
  await lockApprovalThreads(tx, [...ids]);
  const updates: ThreadSeq[][] = [];
  for (const { input, pages } of changes) {
    const result = await rewriteCards(tx, actor, pages, input, connected);
    updates.push(result.seqs);
  }
  return updates.flat();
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
        ...botChats(actor, input.botId),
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
      where: { id: input.serverId, ...mcpServerIn(actor) },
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
