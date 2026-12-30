import type {
  AdapterContext,
  MessagingCapabilities,
  MessagingPlatformDescriptor,
  MessagingSurface,
} from "@rakazo/adapter-kit";
import { BOT_MESSAGE_MAX_HOPS, deadlineSignal, redactSecrets } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { RunContext } from "../../runs/assembly/run-context.js";
import type { ToolCall, ToolHandlers } from "../../runs/tools/run-tool-gate.js";
import { MessagingSendError } from "../chat-sdk-surface.js";
import { MESSAGING_PLATFORM_SEND_TIMEOUT_MS } from "../messaging-platform-descriptor.js";
import { splitOutboundBody } from "../messaging-platforms.js";
import {
  businessChatRecipient,
  isTelegramBusinessConversation,
  resolveMessagingThreadId,
} from "./team-chat-messaging.js";
import {
  BROADCAST_TEAM_CHAT_REPLY,
  broadcastTeamChatReplyArgs,
  DELETE_TEAM_CHAT_MESSAGE,
  GET_TEAM_CHAT_MESSAGE_LINK,
  REPLY_BUSINESS_CHAT,
  replyBusinessChatArgs,
  teamChatMessageArgs,
} from "./team-chat-tools.tool-definition.js";

const BROADCAST_KEY = "team-chat-broadcast:";
const BUSINESS_REPLY_KEY = "business-reply:";

/** The key of a reply sent by broadcast_team_chat_reply; delivery reads it to stay silent after. */
export function teamChatBroadcastKeyPrefix(conversationId: string, runId?: string): string {
  return `${BROADCAST_KEY}${conversationId}:${runId ? `${runId}:` : ""}`;
}

/** The key of a reply sent by reply_business_chat. */
function businessReplyKeyPrefix(conversationId: string, runId?: string): string {
  return `${BUSINESS_REPLY_KEY}${conversationId}:${runId ? `${runId}:` : ""}`;
}

/**
 * What joins a reply's first key to the number of each later part. A broadcast's key ends in
 * its tool call's key, which a repeated call already suffixes with `:<n>`, so its parts use `#`.
 */
function partSeparator(key: string): "#" | ":" {
  return key.startsWith(BROADCAST_KEY) || key.startsWith(BUSINESS_REPLY_KEY) ? "#" : ":";
}

/** The first part's key of a later part, or undefined for a first part. */
function partStem(key: string): string | undefined {
  const separator = partSeparator(key);
  const at = key.lastIndexOf(separator);
  return at > 0 && /^\d+$/.test(key.slice(at + 1)) ? key.slice(0, at) : undefined;
}

/** Recorded replies to a team-chat message: `external-message:<id>` and its parts. */
const EXTERNAL_MESSAGE_KEY = /^external-message:([^:]+)/;
/** Replies a run recorded under its own id: a broadcast, or a delegated run's answer. */
const RUN_REPLY_KEY = /^(?:team-chat-broadcast:[^:]+|team-chat-run):([^:]+)/;
/** How many of the bot's sent messages one lookup page reads. */
const RECENT_SENT_LIMIT = 50;
/** How many pages a search for the bot's latest eligible post reads before giving up. */
const MAX_SENT_SCAN_PAGES = 20;

type Conversation = {
  id: string;
  provider: string;
  externalKey: string;
  displayName: string | null;
  conversationId: string;
  thread: { id: string } | null;
};
type ReceivedMessage = { id: string; providerEventId: string; replyThreadId: string | null };
type WakingMessage = ReceivedMessage & {
  kind: string;
  senderId: string;
  senderIsBot: boolean;
  batchContext: string | null;
};

type TeamChatScope = {
  conversation: Conversation;
  waking: WakingMessage | null;
  capabilities: MessagingCapabilities;
  outbound: MessagingPlatformDescriptor["outbound"];
};

/**
 * The team-chat conversation a run answers in, read only through its own Space and bot, with
 * what its platform can do. Null for any other run.
 */
async function loadTeamChatScope(
  prisma: Pick<PrismaClient, "externalConversation" | "externalMessage">,
  surface: Pick<MessagingSurface, "platforms"> | undefined,
  run: { spaceId: string; botId: string; externalConversationId: string | null; runIds: string[] },
): Promise<TeamChatScope | null> {
  if (!surface || !run.externalConversationId) return null;
  const conversation = await prisma.externalConversation.findFirst({
    where: { id: run.externalConversationId, spaceId: run.spaceId, botId: run.botId },
    select: {
      id: true,
      provider: true,
      externalKey: true,
      displayName: true,
      conversationId: true,
      thread: { select: { id: true } },
    },
  });
  if (!conversation) return null;
  const platform = surface.platforms().find((entry) => entry.provider === conversation.provider);
  if (!platform) return null;
  const waking = await prisma.externalMessage.findFirst({
    where: { externalConversationId: conversation.id, runId: { in: run.runIds } },
    select: {
      id: true,
      providerEventId: true,
      replyThreadId: true,
      kind: true,
      senderId: true,
      senderIsBot: true,
      batchContext: true,
    },
  });
  return { conversation, waking, capabilities: platform.capabilities, outbound: platform.outbound };
}

/** A message someone wrote to the bot, not one it only overheard or another bot's. */
function addressedToBot(waking: WakingMessage | null): waking is WakingMessage {
  return Boolean(waking && waking.kind !== "ambient" && !waking.senderIsBot);
}

/** Which team-chat tools a run is offered: each needs its platform's support. */
export async function teamChatRunCapabilities(
  ...args: Parameters<typeof teamChatRunScope>
): Promise<{
  broadcastReply: boolean;
  businessReply: boolean;
  messageLinks: boolean;
  deleteOwnMessage: boolean;
}> {
  const scope = await teamChatRunScope(...args);
  return {
    broadcastReply: Boolean(
      scope?.capabilities.broadcastReply &&
        addressedToBot(scope.waking) &&
        scope.waking.replyThreadId,
    ),
    businessReply: Boolean(
      scope &&
        isTelegramBusinessConversation(scope.conversation.conversationId) &&
        addressedToBot(scope.waking),
    ),
    messageLinks: Boolean(scope?.capabilities.messageLinks),
    deleteOwnMessage: Boolean(scope?.capabilities.deleteOwnMessage),
  };
}

/** The team-chat conversation of a run whose chat is `thread`, as its tools act in it. */
async function teamChatRunScope(
  deps: Pick<RunContext["deps"], "prisma" | "messaging">,
  run: { id: string; spaceId: string; botId: string; delegatedFromRunId: string | null },
  thread: { externalConversationId: string | null },
) {
  const surface = deps.messaging?.surface;
  const scope = await loadTeamChatScope(deps.prisma, surface, {
    spaceId: run.spaceId,
    botId: run.botId,
    externalConversationId: thread.externalConversationId,
    runIds: [run.id, ...(run.delegatedFromRunId ? [run.delegatedFromRunId] : [])],
  });
  return scope && surface ? { ...scope, surface } : null;
}

async function runScope(ctx: RunContext) {
  const thread = await ctx.deps.prisma.thread.findUnique({
    where: { id: ctx.source.conversationThreadId ?? ctx.thread.id },
    select: { externalConversationId: true },
  });
  return thread && teamChatRunScope(ctx.deps, ctx.run, thread);
}

function adapterContext(ctx: RunContext, operation: string): AdapterContext {
  return {
    operationId: `${ctx.run.id}:${operation}`,
    traceId: ctx.run.id,
    spaceId: ctx.run.spaceId,
    userId: ctx.run.userId,
    botId: ctx.run.botId,
    runId: ctx.run.id,
    signal: deadlineSignal(MESSAGING_PLATFORM_SEND_TIMEOUT_MS, ctx.context.signal),
  };
}

/** One of this conversation's own threads: its channel, or a thread in it. Null for a malformed id. */
function channelWhere(conversation: Conversation) {
  const [platform, channelId] = conversation.conversationId.split(":");
  if (!platform || !channelId) return null;
  const channel = `${platform}:${channelId}`;
  return { OR: [{ threadId: channel }, { threadId: { startsWith: `${channel}:` } }] };
}

type SentCursor = { createdAt: Date; id: string };
type SentFilter = { messageId?: string; threadId?: string; keyStem?: string };

type SentMessage = {
  id: string;
  idempotencyKey: string;
  threadId: string;
  providerHandle: string;
  sourceMessageId: string | null;
};

/**
 * The bot's sent messages in this conversation, newest first: rows in its channel recorded for
 * a reply in its own thread, a reply to one of its messages, or a broadcast in it. A deleted
 * one stays sent with an empty handle, so nothing resends it and it is never offered again.
 */
async function ownSentMessages(
  prisma: PrismaClient,
  conversation: Conversation,
  where: SentFilter = {},
): Promise<SentMessage[]> {
  return (await sentPage(prisma, conversation, where)).rows;
}

/** One page of the bot's sent messages here, and where the next page starts when there is one. */
async function sentPage(
  prisma: PrismaClient,
  conversation: Conversation,
  where: SentFilter,
  before?: SentCursor,
): Promise<{ rows: SentMessage[]; next: SentCursor | null }> {
  const channel = channelWhere(conversation);
  if (!channel) return { rows: [], next: null };
  const candidates = await prisma.messagingOutbound.findMany({
    where: {
      ...(where.threadId ? { threadId: where.threadId } : {}),
      kind: "team",
      status: "sent",
      AND: [
        channel,
        // A post is named by its own id or by the chat message it delivered.
        ...(where.messageId
          ? [{ OR: [{ id: where.messageId }, { sourceMessageId: where.messageId }] }]
          : []),
        ...(where.keyStem
          ? [
              {
                OR: [
                  { idempotencyKey: where.keyStem },
                  {
                    idempotencyKey: {
                      startsWith: `${where.keyStem}${partSeparator(where.keyStem)}`,
                    },
                  },
                ],
              },
            ]
          : []),
        ...(before
          ? [
              {
                OR: [
                  { createdAt: { lt: before.createdAt } },
                  { createdAt: before.createdAt, id: { lt: before.id } },
                ],
              },
            ]
          : []),
        { providerHandle: { not: null } },
        { providerHandle: { not: "" } },
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: RECENT_SENT_LIMIT,
    select: {
      id: true,
      idempotencyKey: true,
      threadId: true,
      providerHandle: true,
      sourceMessageId: true,
      createdAt: true,
    },
  });
  const last = candidates.at(-1);
  const next =
    candidates.length === RECENT_SENT_LIMIT && last
      ? { createdAt: last.createdAt, id: last.id }
      : null;
  const sourceIds = [...new Set(candidates.flatMap((row) => row.sourceMessageId ?? []))];
  const externalIds = [
    ...new Set(
      candidates.flatMap((row) => EXTERNAL_MESSAGE_KEY.exec(row.idempotencyKey)?.[1] ?? []),
    ),
  ];
  const [inThread, inConversation] = await Promise.all([
    conversation.thread && sourceIds.length
      ? prisma.message.findMany({
          where: { id: { in: sourceIds }, threadId: conversation.thread.id },
          select: { id: true },
        })
      : [],
    externalIds.length
      ? prisma.externalMessage.findMany({
          where: { id: { in: externalIds }, externalConversationId: conversation.id },
          select: { id: true },
        })
      : [],
  ]);
  const threadMessages = new Set(inThread.map((row) => row.id));
  const conversationMessages = new Set(inConversation.map((row) => row.id));
  const broadcast = teamChatBroadcastKeyPrefix(conversation.id);
  const rows = candidates.flatMap(({ threadId, providerHandle, createdAt: _, ...row }) =>
    threadId &&
    providerHandle &&
    ((row.sourceMessageId && threadMessages.has(row.sourceMessageId)) ||
      conversationMessages.has(EXTERNAL_MESSAGE_KEY.exec(row.idempotencyKey)?.[1] ?? "") ||
      row.idempotencyKey.startsWith(broadcast))
      ? [{ ...row, threadId, providerHandle }]
      : [],
  );
  return { rows, next };
}

/**
 * Every part of the bot's newest reply here that `eligible` keeps, paging back past newer posts
 * it does not, up to a bound. Empty when none is found.
 */
async function latestReply(
  prisma: PrismaClient,
  conversation: Conversation,
  where: SentFilter,
  eligible: (rows: SentMessage[]) => Promise<SentMessage[]>,
): Promise<SentMessage[]> {
  let before: SentCursor | undefined;
  for (let page = 0; page < MAX_SENT_SCAN_PAGES; page += 1) {
    const { rows, next } = await sentPage(prisma, conversation, where, before);
    const [match] = await eligible(rows);
    if (match) {
      // Its parts may straddle a page, so they are read together.
      const keyStem = partStem(match.idempotencyKey) ?? match.idempotencyKey;
      const parts = await ownSentMessages(prisma, conversation, {
        threadId: match.threadId,
        keyStem,
      });
      return replyParts(parts, match);
    }
    if (!next) break;
    before = next;
  }
  return [];
}

/**
 * Who each sent message was written for: the sender of the team-chat message it answered,
 * through the run that answered it. Absent when that cannot be told.
 */
async function writtenFor(
  prisma: PrismaClient,
  conversation: Conversation,
  rows: SentMessage[],
): Promise<Map<string, string>> {
  type Origin = {
    senderId: string;
    kind: string;
    senderIsBot: boolean;
    batchContext: string | null;
  };
  const originSelect = { senderId: true, kind: true, senderIsBot: true, batchContext: true };
  // A post the bot made on its own from overheard talk was written for no one.
  const writer = (origin: Origin | undefined) =>
    origin && origin.kind !== "ambient" && !origin.senderIsBot && !origin.batchContext
      ? origin.senderId
      : undefined;
  const externalIds = new Set<string>();
  const startRuns = new Set<string>();
  for (const row of rows) {
    const externalId = EXTERNAL_MESSAGE_KEY.exec(row.idempotencyKey)?.[1];
    const runId = RUN_REPLY_KEY.exec(row.idempotencyKey)?.[1];
    if (externalId) externalIds.add(externalId);
    else if (runId) startRuns.add(runId);
  }
  const byExternal = new Map<string, Origin>(
    externalIds.size
      ? (
          await prisma.externalMessage.findMany({
            where: { externalConversationId: conversation.id, id: { in: [...externalIds] } },
            select: { id: true, ...originSelect },
          })
        ).map(({ id, ...origin }) => [id, origin])
      : [],
  );
  // A delegated run answers through the runs that asked it, back to the one a message woke:
  // each step reads every chain still open at once.
  const byRun = new Map<string, Origin | undefined>();
  const chains = new Map(
    [...startRuns].map((runId) => [runId, { at: runId, seen: new Set([runId]) }]),
  );
  for (let hop = 0; hop <= BOT_MESSAGE_MAX_HOPS && chains.size; hop += 1) {
    const at = [...new Set([...chains.values()].map((chain) => chain.at))];
    const origins = new Map<string, Origin>();
    for (const { runId, ...origin } of await prisma.externalMessage.findMany({
      where: { externalConversationId: conversation.id, runId: { in: at } },
      select: { runId: true, ...originSelect },
    }))
      if (runId && !origins.has(runId)) origins.set(runId, origin);
    const open = at.filter((runId) => !origins.has(runId));
    const parents = new Map(
      open.length
        ? (
            await prisma.run.findMany({
              where: { id: { in: open } },
              select: {
                id: true,
                delegatedFromRunId: true,
                sourceMessage: { select: { replyTo: { select: { runId: true } } } },
              },
            })
          ).map((run) => [
            run.id,
            run.delegatedFromRunId ?? run.sourceMessage?.replyTo?.runId ?? null,
          ])
        : [],
    );
    for (const [start, chain] of chains) {
      const origin = origins.get(chain.at);
      const parent = parents.get(chain.at);
      if (origin || !parent || chain.seen.has(parent)) {
        byRun.set(start, origin);
        chains.delete(start);
      } else {
        chain.seen.add(parent);
        chain.at = parent;
      }
    }
  }
  const senders = new Map<string, string>();
  for (const row of rows) {
    const externalId = EXTERNAL_MESSAGE_KEY.exec(row.idempotencyKey)?.[1];
    const runId = RUN_REPLY_KEY.exec(row.idempotencyKey)?.[1];
    const sender = writer(
      externalId ? byExternal.get(externalId) : runId ? byRun.get(runId) : undefined,
    );
    if (sender) senders.set(row.id, sender);
  }
  return senders;
}

/** The parts one reply was split into: its first part's key, then that key with each part number. */
function replyParts(rows: SentMessage[], chosen: SentMessage): SentMessage[] {
  const stem = partStem(chosen.idempotencyKey);
  const first =
    stem && rows.some((row) => row.idempotencyKey === stem) ? stem : chosen.idempotencyKey;
  return rows.filter(
    (row) =>
      row.threadId === chosen.threadId &&
      (row.idempotencyKey === first || partStem(row.idempotencyKey) === first),
  );
}

async function broadcastReply(ctx: RunContext, call: ToolCall) {
  const input = broadcastTeamChatReplyArgs.safeParse(call.args);
  const message = input.success ? redactSecrets(input.data.message, ctx.secrets).trim() : "";
  if (!message) return call.finish({ error: "message is required." });
  const scope = await runScope(ctx);
  const waking = scope?.waking ?? null;
  const replyThreadId = addressedToBot(waking) ? waking.replyThreadId : null;
  if (!scope?.capabilities.broadcastReply || !replyThreadId)
    return call.finish({ error: "Only a reply to a message in a team chat thread can be shared." });
  // The row is the Space's through the message it answers, as every team-chat reply is.
  const sourceMessageId = ctx.run.sourceMessageId;
  if (!sourceMessageId) return call.finish({ error: "This run has no message to reply to." });
  const prior = await claimUnlessClaimed(call);
  if (prior !== undefined) {
    if ((prior as { ok?: unknown }).ok === true) ctx.state.teamChatBroadcastSent = true;
    return prior;
  }
  const { conversation, surface } = scope;
  const threadId = resolveMessagingThreadId(conversation.conversationId, replyThreadId);
  const key = `${teamChatBroadcastKeyPrefix(conversation.id, ctx.run.id)}${call.effectKey}`;
  const parts = splitOutboundBody(scope.outbound, message);
  const keys = parts.map((_, index) => (index === 0 ? key : `${key}#${index + 1}`));
  const sent = new Map<string, SentPart>(
    (
      await ctx.deps.prisma.messagingOutbound.findMany({
        where: { idempotencyKey: { in: keys }, status: "sent", providerHandle: { not: null } },
        select: { id: true, idempotencyKey: true, providerHandle: true },
      })
    ).map((row) => [row.idempotencyKey, row]),
  );
  // The reply shows in the channel once its first part is out, even if a later part fails.
  if (sent.has(key)) ctx.state.teamChatBroadcastSent = true;
  // Each part is recorded once it is out, so a retried call sends only what is missing, and
  // only the first part shows in the channel.
  for (const [index, body] of parts.entries()) {
    const idempotencyKey = keys[index]!;
    if (sent.has(idempotencyKey)) continue;
    if (ctx.context.signal.aborted) return broadcastStopped(ctx, call, sent.get(key), CANCELLED);
    let result: Awaited<ReturnType<MessagingSurface["sendToThread"]>>;
    try {
      result = await surface.sendToThread(
        {
          threadId,
          body,
          idempotencyKey,
          broadcastToChannel: index === 0,
          botName: ctx.bot.name,
        },
        adapterContext(ctx, BROADCAST_TEAM_CHAT_REPLY),
      );
    } catch (error) {
      getLogger().warn("team chat broadcast not sent", { error });
      // Without a provider idempotency key, a send that failed in transit may still have posted.
      const refused = error instanceof MessagingSendError && error.permanent;
      return broadcastStopped(
        ctx,
        call,
        sent.get(key),
        refused
          ? { error: "The chat app rejected sharing that reply." }
          : {
              uncertain: true,
              error:
                "Could not confirm whether the reply was shared to the channel. Check the channel before trying again.",
            },
      );
    }
    // The part is out, so a failed write must not fail the call: it stays sent but unrecorded.
    const row = await bestEffort(
      "team chat broadcast record",
      ctx.deps.prisma.messagingOutbound.upsert({
        where: { idempotencyKey },
        create: {
          idempotencyKey,
          kind: "team",
          threadId,
          body,
          status: "sent",
          providerHandle: result.handle,
          sourceMessageId,
        },
        update: { status: "sent", providerHandle: result.handle },
        select: { id: true, idempotencyKey: true, providerHandle: true },
      }),
    );
    sent.set(idempotencyKey, row ?? { id: null, idempotencyKey, providerHandle: result.handle });
    if (index === 0) ctx.state.teamChatBroadcastSent = true;
  }
  const first = sent.get(key)!;
  const permalink =
    scope.capabilities.messageLinks && first.providerHandle && !ctx.context.signal.aborted
      ? // The reply is out; a missing link never fails it.
        await bestEffort(
          "team chat broadcast link",
          surface.getMessageLink?.(
            threadId,
            first.providerHandle,
            adapterContext(ctx, "message_link"),
          ),
        )
      : null;
  return call.finish({ ok: true, ...messageId(first), ...(permalink ? { permalink } : {}) });
}

async function replyBusinessChat(ctx: RunContext, call: ToolCall) {
  const input = replyBusinessChatArgs.safeParse(call.args);
  const message = input.success ? redactSecrets(input.data.message, ctx.secrets).trim() : "";
  if (!message) return call.finish({ error: "message is required." });
  const scope = await runScope(ctx);
  if (
    !scope ||
    !isTelegramBusinessConversation(scope.conversation.conversationId) ||
    !addressedToBot(scope.waking)
  ) {
    return call.finish({ error: "Only a Telegram Business conversation can be answered here." });
  }
  const expectedTo = businessChatRecipient(scope.conversation);
  if (input.success && input.data.to !== undefined && input.data.to !== expectedTo) {
    return call.finish({
      error: "Telegram Business replies can only be sent to this conversation's contact.",
    });
  }
  const sourceMessageId = ctx.run.sourceMessageId;
  if (!sourceMessageId) return call.finish({ error: "This run has no message to reply to." });
  const prior = await claimUnlessClaimed(call);
  if (prior !== undefined) {
    if ((prior as { ok?: unknown }).ok === true) ctx.state.teamChatBroadcastSent = true;
    return prior;
  }
  const { conversation, surface } = scope;
  const threadId = conversation.conversationId;
  const key = `${businessReplyKeyPrefix(conversation.id, ctx.run.id)}${call.effectKey}`;
  const parts = splitOutboundBody(scope.outbound, message);
  const keys = parts.map((_, index) => (index === 0 ? key : `${key}#${index + 1}`));
  const sent = new Map<string, SentPart>(
    (
      await ctx.deps.prisma.messagingOutbound.findMany({
        where: { idempotencyKey: { in: keys }, status: "sent", providerHandle: { not: null } },
        select: { id: true, idempotencyKey: true, providerHandle: true },
      })
    ).map((row) => [row.idempotencyKey, row]),
  );
  if (sent.has(key)) ctx.state.teamChatBroadcastSent = true;
  for (const [index, body] of parts.entries()) {
    const idempotencyKey = keys[index]!;
    if (sent.has(idempotencyKey)) continue;
    if (ctx.context.signal.aborted) return broadcastStopped(ctx, call, sent.get(key), CANCELLED);
    let result: Awaited<ReturnType<MessagingSurface["sendToThread"]>>;
    try {
      result = await surface.sendToThread(
        {
          threadId,
          body,
          idempotencyKey,
          botName: ctx.bot.name,
        },
        adapterContext(ctx, REPLY_BUSINESS_CHAT),
      );
    } catch (error) {
      getLogger().warn("business chat reply not sent", { error });
      const refused = error instanceof MessagingSendError && error.permanent;
      return broadcastStopped(
        ctx,
        call,
        sent.get(key),
        refused
          ? { error: "Telegram rejected sending that reply." }
          : {
              uncertain: true,
              error:
                "Could not confirm whether the reply was sent. Check the chat before trying again.",
            },
      );
    }
    const row = await bestEffort(
      "business chat reply record",
      ctx.deps.prisma.messagingOutbound.upsert({
        where: { idempotencyKey },
        create: {
          idempotencyKey,
          kind: "team",
          threadId,
          body,
          status: "sent",
          providerHandle: result.handle,
          sourceMessageId,
        },
        update: { status: "sent", providerHandle: result.handle },
        select: { id: true, idempotencyKey: true, providerHandle: true },
      }),
    );
    sent.set(idempotencyKey, row ?? { id: null, idempotencyKey, providerHandle: result.handle });
    if (index === 0) ctx.state.teamChatBroadcastSent = true;
  }
  const first = sent.get(key)!;
  return call.finish({ ok: true, ...messageId(first) });
}

/** A part that is out; its id is null when its row could not be written. */
type SentPart = { id: string | null; idempotencyKey: string; providerHandle: string | null };

function messageId(first: SentPart): { message_id?: string } {
  return first.id ? { message_id: first.id } : {};
}

const CANCELLED = { error: "The run was cancelled." };

/** A broadcast that stopped early: what failed, and the reply when its first part is out. */
async function broadcastStopped(
  ctx: RunContext,
  call: ToolCall,
  first: SentPart | undefined,
  failure: { error: string; uncertain?: true },
): Promise<unknown> {
  if (!first) return call.finish(failure);
  const partial = {
    ok: true,
    ...messageId(first),
    partial: true,
    ...failure,
    error: `Could not post every part of the reply. ${failure.error}`,
  };
  // Not settled: the claim goes back, so a replay of the call sends only the parts not yet out.
  if (call.applied && call.claimedEffect) {
    const released = await ctx.deps.prisma.externalEffect.updateMany({
      where: { id: call.applied.effect.id, status: "executing" },
      data: { status: call.applied.effect.status === "approved" ? "approved" : "intended" },
    });
    if (released.count !== 1) return call.finish(partial);
    call.claimedEffect = false;
  }
  return partial;
}

/** Claims the call's effect unless the gate already did, as it does for an approved call. */
async function claimUnlessClaimed(call: ToolCall): Promise<unknown | undefined> {
  if (!call.applied || call.claimedEffect) return undefined;
  return call.claimOrReturn("intended");
}

/** The message a link opens: one received in this conversation, or one the bot sent there. */
async function linkTarget(
  ctx: RunContext,
  scope: TeamChatScope,
  messageId: string | undefined,
): Promise<{ threadId: string; handle: string } | null> {
  const { conversation, waking } = scope;
  const received = (message: ReceivedMessage | null) =>
    message && {
      threadId: resolveMessagingThreadId(conversation.conversationId, message.replyThreadId),
      handle: message.providerEventId,
    };
  const select = { id: true, providerEventId: true, replyThreadId: true } as const;
  if (!messageId)
    // A run the owner started in the app answers no one message: the newest stands in.
    return received(
      waking ??
        (await ctx.deps.prisma.externalMessage.findFirst({
          where: { externalConversationId: conversation.id },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select,
        })),
    );
  const external = await ctx.deps.prisma.externalMessage.findFirst({
    where: {
      externalConversationId: conversation.id,
      OR: [{ id: messageId }, { threadMessageId: messageId }],
    },
    select,
  });
  if (external) return received(external);
  const rows = await ownSentMessages(ctx.deps.prisma, conversation, { messageId });
  // A reply named by its chat message opens at its first part.
  const own = rows.find((row) => row.id === messageId) ?? rows.at(-1);
  return own ? { threadId: own.threadId, handle: own.providerHandle } : null;
}

async function messageLink(ctx: RunContext, call: ToolCall) {
  const input = teamChatMessageArgs.safeParse(call.args);
  if (!input.success) return call.finish({ error: "message_id must be a message id." });
  const scope = await runScope(ctx);
  const getMessageLink = scope?.surface.getMessageLink?.bind(scope.surface);
  if (!scope?.capabilities.messageLinks || !getMessageLink)
    return call.finish({ error: "Message links are unavailable in this conversation." });
  const target = await linkTarget(ctx, scope, input.data.message_id);
  if (!target) return call.finish({ error: "No such message in this conversation." });
  if (ctx.context.signal.aborted) return call.finish(CANCELLED);
  let permalink: string | null;
  try {
    permalink = await getMessageLink(
      target.threadId,
      target.handle,
      adapterContext(ctx, GET_TEAM_CHAT_MESSAGE_LINK),
    );
  } catch (error) {
    getLogger().warn("team chat message link failed", { error });
    return call.finish({ error: "The chat app could not link that message." });
  }
  return call.finish(
    permalink ? { ok: true, permalink } : { error: "The chat app has no link for that message." },
  );
}

async function deleteMessage(ctx: RunContext, call: ToolCall) {
  const input = teamChatMessageArgs.safeParse(call.args);
  if (!input.success) return call.finish({ error: "message_id must be a message id." });
  const scope = await runScope(ctx);
  const remove = scope?.surface.deleteMessage?.bind(scope.surface);
  if (!scope?.capabilities.deleteOwnMessage || !remove)
    return call.finish({ error: "Deleting messages is unavailable in this conversation." });
  const { conversation, waking } = scope;
  const { prisma } = ctx.deps;
  // The owner may delete any of the bot's posts; anyone else only one written for them.
  const owner = await deletesAnyPost(ctx);
  // A turn that answers a batch speaks for no one person, whichever message woke it.
  if (!owner && (!addressedToBot(waking) || waking.batchContext))
    return call.finish({ error: NOT_YOURS });
  const mine = async (rows: SentMessage[]) => {
    if (owner) return rows;
    const senders = await writtenFor(prisma, conversation, rows);
    return rows.filter((row) => senders.get(row.id) === waking!.senderId);
  };
  const messageId = input.data.message_id;
  let targets: SentMessage[];
  if (messageId) {
    const named = await ownSentMessages(prisma, conversation, { messageId });
    const rows = await mine(named);
    if (named.length && !rows.length) return call.finish({ error: NOT_YOURS });
    // One post by its own id; a whole reply, every part, by the chat message it delivered.
    const exact = rows.find((row) => row.id === messageId);
    targets = exact ? [exact] : rows[0] ? replyParts(rows, rows[0]) : [];
  } else {
    // The latest reply in the thread this run answers, else the latest anywhere here.
    const replyThread =
      waking?.replyThreadId &&
      resolveMessagingThreadId(conversation.conversationId, waking.replyThreadId);
    const inThread = replyThread
      ? await latestReply(prisma, conversation, { threadId: replyThread }, mine)
      : [];
    targets = inThread.length ? inThread : await latestReply(prisma, conversation, {}, mine);
  }
  if (!targets.length)
    return call.finish({ error: "No message you sent in this conversation matches." });
  const prior = await claimUnlessClaimed(call);
  if (prior !== undefined) return prior;
  const context = adapterContext(ctx, DELETE_TEAM_CHAT_MESSAGE);
  let deleted = 0;
  let stopped = "Could not delete every part of that message.";
  for (const row of targets) {
    if (ctx.context.signal.aborted) {
      stopped = `${stopped} ${CANCELLED.error}`;
      break;
    }
    try {
      if (!(await remove(row.threadId, row.providerHandle, context))) break;
    } catch (error) {
      getLogger().warn("team chat message not deleted", { error });
      break;
    }
    await prisma.messagingOutbound.updateMany({
      where: { id: row.id, providerHandle: row.providerHandle },
      data: { providerHandle: "" },
    });
    deleted += 1;
  }
  return call.finish(
    deleted === targets.length
      ? { ok: true, deleted_count: deleted }
      : deleted
        ? {
            ok: true,
            deleted_count: deleted,
            partial: true,
            error: stopped,
          }
        : ctx.context.signal.aborted
          ? CANCELLED
          : { error: "The chat app could not delete that message." },
  );
}

/**
 * The bot's creator or an owner of its Space, asking outside a chat with other people. The run
 * kind alone is not enough: any Space member can start an app run on the linked thread.
 */
async function deletesAnyPost(ctx: RunContext): Promise<boolean> {
  if (ctx.source.messagingChannelRun) return false;
  if (ctx.bot.userId === ctx.run.userId) return true;
  const member = await ctx.deps.prisma.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: ctx.run.spaceId, userId: ctx.run.userId } },
    select: { role: true },
  });
  return member?.role === "owner";
}

const NOT_YOURS = "Only the person this post was written for or the bot's owner can delete it.";

export const teamChatTools: ToolHandlers = {
  [BROADCAST_TEAM_CHAT_REPLY]: broadcastReply,
  [REPLY_BUSINESS_CHAT]: replyBusinessChat,
  [GET_TEAM_CHAT_MESSAGE_LINK]: messageLink,
  [DELETE_TEAM_CHAT_MESSAGE]: deleteMessage,
};
