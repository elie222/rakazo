import { messagingReplyJobKey } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { externalConversationAsksPath, pageWebAppUrl } from "@rakazo/contracts";
import {
  BACKGROUND_HELPER_TRIGGER,
  BOT_MESSAGE_MAX_HOPS,
  botMessageHopExhausted,
  chatAppAskText,
  chatAppCardText,
  chatAppTakeoverText,
  nextBotMessageHop,
  pageLink,
  pageLinksAsTitles,
  productTextLines,
  teamChatResponseText,
} from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import {
  accountDeactivated,
  appendEventInTransaction,
  CrossSpaceCommunicationBlockedError,
  createThreadMessageInTransaction,
  crossSpaceCommunicationAllowed,
  isPrivateBot,
  JsonColumnMismatchError,
  readJsonColumn,
  readMessageBlocks,
  reportJsonColumnOnce,
  runAsSystem,
  SpaceDeletionInProgressError,
  sharedBotMessagingIdentity,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { z } from "zod";
import { loadRunOrigin } from "../runs/lifecycle/run-origin.js";
import { isUserProgressClientNonce } from "../runs/lifecycle/user-progress.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import {
  isLinkedChat,
  linkedChatThread,
  OwnerChatMovedError,
} from "../threads/linked-chat-thread.js";
import { loadBotMessageContext } from "./bot-messages.js";
import type { OutboundLane, OutboundRow } from "./messaging-outbound-queue.js";
import { lockLane, MessagingOutboundQueue } from "./messaging-outbound-queue.js";
import { attributedReply, splitOutboundBody } from "./messaging-platforms.js";
import type { TeamChatReply } from "./team-chat/team-chat-delivery.js";
import { loadTeamChatReply } from "./team-chat/team-chat-delivery.js";
import { resolveMessagingThreadId } from "./team-chat/team-chat-messaging.js";
import { teamChatBroadcastKeyPrefix } from "./team-chat/team-chat-tools.js";

const SteeringDeliveryProof = z.object({ externalSafe: z.boolean().optional() });

function steeringAllowsExternalDelivery(event: { id: string; payload: unknown }): boolean {
  const row = { table: "events", column: "payload", id: event.id };
  try {
    return (
      readJsonColumn(SteeringDeliveryProof, event.payload, row, "reject").externalSafe === true
    );
  } catch (error) {
    if (!(error instanceof JsonColumnMismatchError)) throw error;
    reportJsonColumnOnce("delegated reply has unreadable steering provenance", row);
    return false;
  }
}

type PageLinker = (page: { id: string; title: string }) => string;

const TERMINAL_RUN = ["completed", "failed", "cancelled"];

/** One reply's rows: its text, split into message-sized parts, and its files. */
type ReplyRows = { parts: OutboundRow[]; files: OutboundRow[] };

/** The outbound queue, plus turning what a run said into replies where its turn came from. */
export class MessagingDelivery extends MessagingOutboundQueue {
  /**
   * Records and sends what a run said where its turn came from: a 1:1 chat or group, the
   * team-chat thread that started it, or the thread a delegation chain started in. `progress`
   * sends a running 1:1 run's interim messages; everything else waits for the run to pause or end.
   */
  async deliverRun(runId: string, options: { progress?: boolean } = {}): Promise<void> {
    await runAsSystem("deliver what a run said", async () => {
      const run = await this.deps.prisma.run.findUnique({
        where: { id: runId },
        include: {
          sourceMessage: true,
          bot: { select: { name: true, conversationMode: true } },
          thread: {
            select: { memberUserId: true, externalConversation: { select: { botId: true } } },
          },
          externalMessage: { include: { externalConversation: true } },
        },
      });
      if (!run) return;
      const terminal = TERMINAL_RUN.includes(run.status);
      const lanes: OutboundLane[] = [];
      if (run.trigger === "helper_result") {
        const origin = await loadRunOrigin(this.deps.prisma, run);
        // Consumed steering rows may already be deleted after the reply. Older claim events
        // carry no privacy provenance, so a result influenced by them stays in the app.
        const steering = origin
          ? await this.deps.prisma.event.findMany({
              where: { runId: run.id, type: "run.steering.claimed" },
              select: { id: true, payload: true },
            })
          : [];
        if (origin && !options.progress && steering.every(steeringAllowsExternalDelivery)) {
          if (origin.thread.externalConversationId) {
            if (terminal) {
              const external = await this.deps.prisma.externalMessage.findUnique({
                where: { runId: origin.id },
                select: {
                  replyThreadId: true,
                  externalConversation: { select: { provider: true, conversationId: true } },
                },
              });
              if (external) {
                const lane = await this.recordDelegatedReply(run, external);
                if (lane) lanes.push(lane);
              }
            }
          } else if (origin.trigger === "messaging") {
            const source = origin.sourceMessage
              ? readMessageBlocks(origin.sourceMessage)
              : undefined;
            const channel = source?.blocks.find(
              (block): block is Extract<MessageBlock, { kind: "channel_message" }> =>
                block.kind === "channel_message",
            );
            if (source?.intact !== false) {
              const privateMessages = channel
                ? await this.deps.prisma.message.findMany({
                    where: { runId: { in: [origin.id, run.delegatedFromRunId!] } },
                    select: { id: true, blocks: true },
                  })
                : [];
              const privateAnswer = privateMessages.some((message) => {
                const { blocks, intact } = readMessageBlocks(message);
                return (
                  !intact ||
                  blocks.some((block) => block.kind === "ask" && block.status === "answered")
                );
              });
              if (!privateAnswer) {
                const lane = channel
                  ? await this.recordChannelRun(run, channel)
                  : await this.recordDirectRun(run, false);
                if (lane) lanes.push(lane);
              }
            }
          }
        }
      } else if (run.externalMessage) {
        // Team chat answers once, when the run ends, and says what the run waits on in the app
        // while it waits; nothing of it goes to a linked 1:1 chat.
        if (!options.progress) {
          const teamRun = { ...run, externalMessage: run.externalMessage };
          const lane = terminal
            ? await this.recordTeamChatReply(teamRun)
            : await this.recordTeamChatAsks(teamRun);
          if (lane) lanes.push(lane);
        }
      } else if (run.trigger === "routine") {
        if (
          !options.progress &&
          run.status === "completed" &&
          run.routineReplyMessageId &&
          run.routineReplyIdentityId &&
          (await this.deps.prisma.$transaction((tx) => isLinkedChat(tx, run)))
        ) {
          const lane = await this.recordDirectRun(run, false, false, true);
          if (lane) lanes.push(lane);
        }
      } else if (run.trigger === "messaging") {
        const source = run.sourceMessage ? readMessageBlocks(run.sourceMessage) : undefined;
        const channelBlock = source?.blocks.find(
          (block): block is Extract<MessageBlock, { kind: "channel_message" }> =>
            block.kind === "channel_message",
        );
        if (channelBlock) {
          if (!options.progress) {
            const lane = await this.recordChannelRun(run, channelBlock);
            if (lane) lanes.push(lane);
          }
        } else if (source?.intact !== false) {
          // A source that lost entries may have lost its channel marker, so a group reply could
          // land in the owner's direct chat: that one stays in the app.
          const lane = await this.recordDirectRun(run, options.progress ?? false);
          if (lane) lanes.push(lane);
        }
      } else if (run.trigger === BACKGROUND_HELPER_TRIGGER && !terminal && !options.progress) {
        // A helper a team-chat run started waits on the owner in that conversation too.
        const origin = await loadRunOrigin(this.deps.prisma, run);
        const external =
          origin?.thread.externalConversationId &&
          (await this.deps.prisma.externalMessage.findUnique({
            where: { runId: origin.id },
            include: { externalConversation: true },
          }));
        if (external) {
          const lane = await this.recordTeamChatAsks({ ...run, externalMessage: external });
          if (lane) lanes.push(lane);
        }
      } else if (run.trigger === "bot_message" && !options.progress) {
        // A delegated run answers its owner's 1:1 chat. A run in a team-chat conversation's own
        // thread, by its bot, answers in the team-chat thread the delegation started in once it
        // ends, and like team chat sends its 1:1 chat only a question it waits on. Only that run
        // runs with the shared chat's privacy: a continuation in the bot's private thread may
        // have read its owner's memory and stays in the app.
        // The chat app has no quiet message, so it gets what the app marks unread: a failure or
        // an answer to this bot's own request. Other bot-to-bot talk sends only a question the
        // run waits on the owner for.
        const inTeamChat = run.thread.externalConversation?.botId === run.botId;
        const news =
          !inTeamChat &&
          (run.status === "failed" ||
            (await loadBotMessageContext(this.deps.prisma, run.sourceMessageId))
              ?.repliesToRequest === true);
        const direct = await this.recordDirectRun(run, false, !news, true);
        if (direct) lanes.push(direct);
        if ((run.status === "completed" || run.status === "failed") && inTeamChat) {
          const delegated = await this.recordDelegatedReply(run);
          if (delegated) lanes.push(delegated);
        }
      }
      if (!options.progress) {
        if (run.trigger === "messaging" || run.trigger === "helper_result") {
          await this.deps.prisma.run.updateMany({
            where: { id: runId },
            data: { messagingMirroredAt: new Date() },
          });
        }
        // Recorded: the rows carry their own backups now.
        if (
          terminal &&
          (run.trigger === "messaging" ||
            run.trigger === "bot_message" ||
            run.trigger === "helper_result" ||
            run.routineReplyMessageId)
        )
          await this.deps.jobs.cancel(messagingReplyJobKey(runId));
      }
      await this.send(lanes);
    });
  }

  /**
   * A 1:1 messaging run's messages, and a delegated run's, go to the bot's linked chat. One row
   * per platform-sized part, then one per image or file, so a retry re-sends only the parts that
   * failed. `progress` sends a running run's interim messages up to the first other message that
   * sends anything, such as a card or a file: it waits for the whole reply, and nothing posted
   * after it goes ahead of it.
   */
  private async recordDirectRun(
    run: {
      id: string;
      spaceId: string;
      botId: string;
      userId: string;
      status: string;
      bot: { conversationMode: string };
      thread: { memberUserId: string | null };
      threadId: string;
      routineReplyMessageId?: string | null;
      routineReplyIdentityId?: string | null;
    },
    progress: boolean,
    onlyAsks = false,
    unsolicited = false,
  ): Promise<OutboundLane | undefined> {
    // The linked DM is one person's chat: the owner's for a shared chat, the member's for their
    // private chat. Another member's run on this bot, such as a reply to their message_bot, stays
    // in the app instead of reaching that person's chat app.
    const member = run.thread.memberUserId;
    if (!member && isPrivateBot(run.bot)) return undefined;
    const identity = await this.deps.prisma.messagingIdentity.findUnique({
      where: { botId_userId: { botId: run.botId, userId: member ?? run.userId } },
    });
    if (!identity || identity.userId !== run.userId) return undefined;
    if (run.routineReplyIdentityId && identity.id !== run.routineReplyIdentityId) return undefined;
    const platform = await this.resolvePlatform(identity.provider);
    if (unsolicited && platform?.capabilities.replyOnly) return undefined;
    const messages = await this.deps.prisma.message.findMany({
      where: {
        runId: run.id,
        role: "bot",
        ...(run.routineReplyMessageId
          ? { id: run.routineReplyMessageId, threadId: run.threadId }
          : {}),
      },
      orderBy: { seq: "asc" },
    });
    const linkedPages = linkedPageIds(messages);
    // A run that ended, such as one cancelled or expired while it waited, leaves its question
    // pending with nothing to resume, so the chat app is not asked it.
    const asks = !TERMINAL_RUN.includes(run.status);
    const rowsByMessage = messages.map((message) => {
      const body = extractText(onlyAsks ? askBlocks(message) : message.blocks, linkedPages, {
        asks,
        appCards: true,
        pageLink: this.pageLink(run.spaceId, platform),
        appUrl:
          this.deps.webOrigin &&
          new URL(`/app/${encodeURIComponent(run.botId)}`, this.deps.webOrigin).href,
      });
      const parts = body ? splitOutboundBody(platform?.outbound, body) : [];
      const key = run.routineReplyMessageId ? `routine:${message.id}` : `msg:${message.id}`;
      return {
        parts: parts.map((part, index) => ({
          idempotencyKey: index === 0 ? key : `${key}:${index + 1}`,
          kind: "dm",
          identityId: identity.id,
          body: part,
          sourceMessageId: message.id,
        })),
        files: (platform?.capabilities.files && !onlyAsks && !run.routineReplyMessageId
          ? extractArtifactIds(message.blocks)
          : []
        ).map((artifactId) => ({
          idempotencyKey: `msg:${message.id}:file:${artifactId}`,
          kind: "dm",
          identityId: identity.id,
          body: "",
          sourceMessageId: message.id,
        })),
      };
    });
    const sends = (reply: ReplyRows) => reply.parts.length + reply.files.length > 0;
    const held = progress
      ? rowsByMessage.findIndex(
          (reply, index) =>
            sends(reply) && !isUserProgressClientNonce(messages[index]!.clientNonce),
        )
      : -1;
    const replies = held === -1 ? rowsByMessage : rowsByMessage.slice(0, held);
    if (!replies.some(sends)) return undefined;
    const lane = { identityId: identity.id };
    await this.recordReplies(lane, replies);
    return lane;
  }

  /**
   * Records each reply's parts, then its files. A reply's parts are recorded together, so a reply
   * whose first part is recorded has them all and gets no more: a release that splits replies at
   * other points would otherwise queue parts that repeat text already sent.
   */
  private async recordReplies(lane: OutboundLane, replies: ReplyRows[]): Promise<void> {
    await this.deps.prisma.$transaction(async (tx) => {
      await lockLane(tx, lane);
      const recorded = await tx.messagingOutbound.findMany({
        where: {
          idempotencyKey: { in: replies.flatMap(({ parts }) => parts[0]?.idempotencyKey ?? []) },
        },
        select: { idempotencyKey: true },
      });
      const split = new Set(recorded.map((row) => row.idempotencyKey));
      await this.recordIn(
        tx,
        lane,
        replies.flatMap(({ parts, files }) => [
          ...(parts[0] && split.has(parts[0].idempotencyKey) ? [] : parts),
          ...files,
        ]),
      );
    });
  }

  /**
   * Channel runs post to the group with an attribution prefix, then fan the post out internally
   * to peer approved bots: context only by default, a waking run on @-mention, bounded by the
   * shared bot-message hop budget.
   */
  private async recordChannelRun(
    run: { id: string; spaceId: string; botId: string },
    channelBlock: Extract<MessageBlock, { kind: "channel_message" }>,
  ): Promise<OutboundLane | undefined> {
    const { prisma } = this.deps;
    const identity = await sharedBotMessagingIdentity(prisma, run.botId);
    // A deactivated person's bot neither posts to the group nor reaches its other bots.
    if (!identity || (await accountDeactivated(prisma, identity.userId))) return undefined;
    const channel = await prisma.messagingChannel.findUnique({
      where: { id: channelBlock.channelId },
    });
    if (!channel) return undefined;
    const owner = await prisma.user.findUnique({
      where: { id: identity.userId },
      select: { name: true },
    });
    const firstName = owner?.name.trim().split(/\s+/)[0] || "Owner";
    const fromLabel = `${firstName}'s agent`;
    const replies = await prisma.message.findMany({
      select: { id: true, blocks: true },
      where: { runId: run.id, role: "bot" },
      orderBy: { seq: "asc" },
    });
    // Ask answers are entered privately in the app. Check the same snapshot as the replies so a
    // resumed run cannot publish an answer-influenced response.
    // A reply that lost entries may have lost its answered ask, so it is not published either.
    if (
      replies.some((message) => {
        const { blocks, intact } = readMessageBlocks(message);
        return (
          !intact || blocks.some((block) => block.kind === "ask" && block.status === "answered")
        );
      })
    )
      return undefined;
    const linkedPages = linkedPageIds(replies);
    const platform = this.platformFor(identity.provider);
    const pageLink = this.pageLink(run.spaceId, platform);
    const messages = replies
      .map((message) => ({ message, text: extractText(message.blocks, linkedPages, { pageLink }) }))
      .filter((entry) => entry.text);
    if (messages.length === 0) return undefined;
    // One row per platform-sized part, like the DM path: the adapter truncates an oversized body
    // instead of failing, which would drop the reply's tail.
    const lane = { identityId: null, threadId: channel.threadId };
    const outbound = platform?.outbound;
    await this.recordReplies(
      lane,
      messages.map(({ message, text }) => ({
        parts: splitOutboundBody(outbound, attributedReply(outbound, fromLabel, text)).map(
          (part, index) => ({
            idempotencyKey: index === 0 ? `msg:${message.id}` : `msg:${message.id}:${index + 1}`,
            kind: "group",
            threadId: channel.threadId,
            body: part,
            sourceMessageId: message.id,
          }),
        ),
        files: [],
      })),
    );
    const hop = nextBotMessageHop(channelBlock.hop);
    const peers = await prisma.messagingChannelMember.findMany({
      where: {
        channelId: channel.id,
        status: "approved",
        identityId: { not: null },
        NOT: { identityId: identity.id },
      },
    });
    await this.fanOutToPeers({ identity, channel, channelBlock, fromLabel, hop, peers, messages });
    return lane;
  }

  private async fanOutToPeers({
    identity,
    channel,
    channelBlock,
    fromLabel,
    hop,
    peers,
    messages,
  }: {
    identity: { provider: string; address: string; botId: string };
    channel: { id: string; name: string | null };
    channelBlock: Extract<MessageBlock, { kind: "channel_message" }>;
    fromLabel: string;
    hop: number;
    peers: Array<{ identityId: string | null }>;
    messages: Array<{ message: { id: string }; text: string }>;
  }): Promise<void> {
    const { prisma, events, jobs } = this.deps;
    for (const { message, text } of messages) {
      for (const peer of peers) {
        const peerIdentity = await prisma.messagingIdentity.findUnique({
          where: { id: peer.identityId! },
        });
        if (!peerIdentity || (await accountDeactivated(prisma, peerIdentity.userId))) continue;
        const peerBot = await prisma.bot.findUnique({
          where: { id: peerIdentity.botId },
          select: { name: true, userId: true },
        });
        // Group posts reach the bot's owner alone; a member's link reaches only their own chat.
        if (peerBot?.userId !== peerIdentity.userId) continue;
        if (!(await crossSpaceCommunicationAllowed(prisma, identity.botId, peerIdentity.botId)))
          continue;
        // A private bot takes the post in its linked owner's own chat, as a direct message.
        const linked = {
          spaceId: peerIdentity.spaceId,
          userId: peerIdentity.userId,
          botId: peerIdentity.botId,
        };
        const firstThread = await linkedChatThread(prisma, linked);
        if (!firstThread) continue;
        const block: MessageBlock = {
          kind: "channel_message",
          provider: identity.provider,
          ...(channelBlock.transport ? { transport: channelBlock.transport } : {}),
          channelId: channel.id,
          fromAddress: identity.address,
          fromLabel,
          text,
          hop,
        };
        const clientNonce = `messaging-peer:${message.id}:${peerIdentity.botId}`;
        const mentioned = new RegExp(`@${escapeRegExp(peerBot.name)}\\b`, "i").test(text);
        const stillLinked = async (tx: Prisma.TransactionClient, threadId: string) => {
          if (!(await isLinkedChat(tx, { ...linked, threadId }))) throw new OwnerChatMovedError();
        };
        const deliver = async (
          peerThread: { id: string; memberUserId: string | null },
          allowRetry: boolean,
        ): Promise<void> => {
          const peerThreadId = peerThread.id;
          try {
            // A private chat's answer stays in the app, never the group, so a mention is context.
            if (mentioned && !peerThread.memberUserId && !botMessageHopExhausted(hop)) {
              const sent = await events
                .sendUserMessage({
                  spaceId: peerIdentity.spaceId,
                  threadId: peerThreadId,
                  botId: peerIdentity.botId,
                  userId: peerIdentity.userId,
                  blocks: [block],
                  prompt: `[Group "${channel.name ?? "group"}" — ${fromLabel}]: ${text}`,
                  trigger: "messaging",
                  clientNonce,
                  crossSpaceSenderBotId: identity.botId,
                  claim: async (tx) => {
                    await stillLinked(tx, peerThreadId);
                    return true;
                  },
                })
                .catch((error: unknown) => {
                  if (
                    error instanceof CrossSpaceCommunicationBlockedError ||
                    error instanceof SpaceDeletionInProgressError
                  )
                    return null;
                  throw error;
                });
              if (sent?.runId) {
                await wakeRun(jobs, sent.runId);
              }
              return;
            }
            // Context only: the peer sees the post in history without a wake.
            const existing = await prisma.message.findUnique({
              where: { threadId_clientNonce: { threadId: peerThreadId, clientNonce } },
            });
            if (existing) return;
            const event = await prisma
              .$transaction(async (tx) => {
                await tx.$queryRaw`SELECT id FROM threads WHERE id = ${peerThreadId} FOR UPDATE`;
                await stillLinked(tx, peerThreadId);
                const created = await createThreadMessageInTransaction(tx, {
                  threadId: peerThreadId,
                  role: "user",
                  blocks: [block],
                  clientNonce,
                });
                if (!(await crossSpaceCommunicationAllowed(tx, identity.botId, peerIdentity.botId)))
                  throw new CrossSpaceCommunicationBlockedError();
                return appendEventInTransaction(tx, {
                  spaceId: peerIdentity.spaceId,
                  threadId: peerThreadId,
                  botId: peerIdentity.botId,
                  type: "thread.message.created",
                  payload: { messageId: created.id, role: "user", blocks: [block] },
                });
              }, THREAD_LOCK_TRANSACTION_OPTIONS)
              .catch((error: unknown) => {
                if (error instanceof CrossSpaceCommunicationBlockedError) return null;
                throw error;
              });
            if (event) await events.notify(peerThreadId, event.seq);
          } catch (error) {
            // Moved again during the retry: fail so the job delivers it once the chat settles.
            if (!(error instanceof OwnerChatMovedError) || !allowRetry) throw error;
            const moved = await linkedChatThread(prisma, linked);
            if (moved) await deliver(moved, false);
          }
        };
        await deliver(firstThread, true);
      }
    }
  }

  /**
   * A team-chat run's answer, in the thread its message came from: the reply, silence when an
   * ambient run chose none, or a short failure notice. Taking the message from running to
   * delivered and recording the reply commit together, so it is recorded once.
   */
  private async recordTeamChatReply(run: {
    id: string;
    spaceId: string;
    status: string;
    sourceMessageId: string | null;
    bot: { name: string };
    externalMessage: {
      id: string;
      kind: string;
      replyThreadId: string | null;
      externalConversation: { id: string; provider: string; conversationId: string };
    };
  }): Promise<OutboundLane | undefined> {
    const message = run.externalMessage;
    const lane = {
      identityId: null,
      threadId: resolveMessagingThreadId(
        message.externalConversation.conversationId,
        message.replyThreadId,
      ),
    };
    const reply =
      run.status === "completed" ? await loadTeamChatReply(this.deps.prisma, run.id) : undefined;
    const ambient = message.kind === "ambient";
    const { provider } = message.externalConversation;
    const files = await this.teamChatFiles(reply, provider);
    // A run that already broadcast its answer may end without more to say in the thread.
    const answeredByBroadcast =
      !reply?.silent &&
      run.status === "completed" &&
      !ambient &&
      !(await this.teamChatReplyText(reply, run, provider, true)) &&
      (await this.deps.prisma.messagingOutbound.count({
        where: {
          idempotencyKey: {
            startsWith: teamChatBroadcastKeyPrefix(message.externalConversation.id, run.id),
          },
          status: "sent",
          providerHandle: { not: null },
        },
        take: 1,
      })) > 0;
    // A reply that only sends a file needs no placeholder text.
    const quiet = ambient || files.length > 0;
    const isBusinessChat = isTelegramBusinessConversation(
      message.externalConversation.conversationId,
    );
    const body =
      run.status === "completed"
        ? reply?.silent || answeredByBroadcast
          ? ""
          : await this.teamChatReplyText(reply, run, provider, quiet)
        : ambient || isBusinessChat
          ? ""
          : `${run.bot.name} could not complete that request. Open Rakazo for details.`;
    const recorded = await this.deps.prisma.$transaction(async (tx) => {
      const claimed = await tx.externalMessage.updateMany({
        where: { id: message.id, status: "running" },
        data: { status: "delivered" },
      });
      if (claimed.count !== 1 || (!body && files.length === 0)) return false;
      const baseKey =
        run.status === "completed"
          ? `external-message:${message.id}`
          : `external-message:${message.id}:failure`;
      const parts = body
        ? splitOutboundBody(this.platformFor(message.externalConversation.provider)?.outbound, body)
        : [];
      await this.recordIn(tx, lane, [
        ...parts.map((part, index) => ({
          idempotencyKey: index === 0 ? baseKey : `${baseKey}:${index + 1}`,
          kind: "team",
          threadId: lane.threadId,
          body: part,
          sourceMessageId: reply?.id ?? run.sourceMessageId,
        })),
        ...teamChatFileRows(files, baseKey, lane.threadId),
      ]);
      return true;
    });
    return recorded ? lane : undefined;
  }

  /**
   * The requests a waiting team-chat run needs its owner to answer, each posted once in its message's
   * thread with where to answer it in the app; `teamRooms` get one line that the bot is waiting.
   */
  private async recordTeamChatAsks(run: {
    id: string;
    spaceId: string;
    bot: { name: string };
    externalMessage: {
      id: string;
      kind: string;
      runId: string | null;
      replyThreadId: string | null;
      externalConversation: { id: string; provider: string; conversationId: string };
    };
  }): Promise<OutboundLane | undefined> {
    const message = run.externalMessage;
    const conversation = message.externalConversation;
    // External contacts in a Telegram Business chat must never see internal
    // owner approval prompts or Rakazo app URLs; those stay in the app.
    if (isTelegramBusinessConversation(conversation.conversationId)) return undefined;
    const platform = await this.resolvePlatform(conversation.provider);
    const inTeamRoom = platform?.capabilities.teamRooms ?? conversation.provider === "teams";
    if (inTeamRoom && message.kind === "ambient") return undefined;
    const waitingLine = `${run.bot.name} is waiting for its owner's approval or answer in Rakazo.`;
    const threadId = resolveMessagingThreadId(conversation.conversationId, message.replyThreadId);
    const appUrl =
      this.deps.webOrigin &&
      new URL(externalConversationAsksPath(conversation.id, run.spaceId), this.deps.webOrigin).href;
    const waiting = await this.deps.prisma.message.findMany({
      where: { runId: run.id, role: "bot" },
      orderBy: { seq: "asc" },
      select: { id: true, blocks: true },
    });
    const rows = waiting.flatMap((reply) => {
      const asks = storedMessageBlocks(reply).filter((block) => block.kind === "ask");
      const request = extractText(asks, new Set(), { asks: true, appUrl });
      const body = request && inTeamRoom ? waitingLine : request;
      const key = `external-message:${message.id}:ask${inTeamRoom ? "" : `:${reply.id}`}`;
      return (body ? splitOutboundBody(platform?.outbound, body) : []).map((part, index) => ({
        idempotencyKey: index === 0 ? key : `${key}:${index + 1}`,
        kind: "team",
        threadId,
        body: part,
        sourceMessageId: reply.id,
      }));
    });
    if (rows.length === 0) return undefined;
    const lane = { identityId: null, threadId };
    const recorded = await this.deps.prisma.$transaction(async (tx) => {
      // The run the message started holds it while it records, so a final reply that claims it
      // comes after; once answered there is nothing left to ask. A helper outlives that reply.
      if (message.runId === run.id) {
        const open = await tx.externalMessage.updateMany({
          where: { id: message.id, status: "running" },
          data: { status: "running" },
        });
        if (open.count !== 1) return false;
      }
      await this.recordIn(tx, lane, rows);
      return true;
    });
    return recorded ? lane : undefined;
  }

  /**
   * A bot another bot delegated to answers in the team-chat thread the chain started in, found by
   * walking the delegation back to a run a team-chat message started.
   */
  private async recordDelegatedReply(
    run: {
      id: string;
      spaceId: string;
      status: string;
      sourceMessageId: string | null;
      bot: { name: string };
    },
    externalOrigin?: {
      replyThreadId: string | null;
      externalConversation: { provider: string; conversationId: string };
    },
  ): Promise<OutboundLane | undefined> {
    const origin = externalOrigin ?? (await this.findExternalOrigin(run.sourceMessageId));
    if (!origin) return undefined;
    const reply =
      run.status === "completed" ? await loadTeamChatReply(this.deps.prisma, run.id) : undefined;
    if (reply?.silent) return undefined;
    const isBusinessChat = isTelegramBusinessConversation(
      origin.externalConversation.conversationId,
    );
    const body =
      run.status === "failed"
        ? isBusinessChat
          ? ""
          : `${run.bot.name} could not complete the delegated request. Open Rakazo for details.`
        : await this.teamChatReplyText(reply, run, origin.externalConversation.provider, true);
    const files = await this.teamChatFiles(reply, origin.externalConversation.provider);
    if (!body && files.length === 0) return undefined;
    const lane = {
      identityId: null,
      threadId: resolveMessagingThreadId(
        origin.externalConversation.conversationId,
        origin.replyThreadId,
      ),
    };
    const recorded = await this.deps.prisma.$transaction(async (tx) => {
      if (!(await claimPreviousReleaseRelay(tx, run.id))) return false;
      const baseKey = `team-chat-run:${run.id}`;
      const parts = body
        ? splitOutboundBody(this.platformFor(origin.externalConversation.provider)?.outbound, body)
        : [];
      await this.recordIn(tx, lane, [
        ...parts.map((part, index) => ({
          idempotencyKey: index === 0 ? baseKey : `${baseKey}:${index + 1}`,
          kind: "team",
          threadId: lane.threadId,
          body: part,
          sourceMessageId: reply?.id ?? run.sourceMessageId,
        })),
        ...teamChatFileRows(files, baseKey, lane.threadId),
      ]);
      return true;
    });
    return recorded ? lane : undefined;
  }

  /**
   * The files a team-chat reply's run attached, where its platform sends files. Resolved like the
   * 1:1 path, so a provider this process has not loaded yet still gets its files.
   */
  private async teamChatFiles(
    reply: TeamChatReply | undefined,
    provider: string,
  ): Promise<TeamChatReply["files"]> {
    if (reply?.silent || !reply?.files.length) return [];
    return (await this.resolvePlatform(provider))?.capabilities.files ? reply.files : [];
  }

  /**
   * A page as a chat app links it, to the page by itself in the web app: as Markdown where the app
   * renders it, else as its title then the address.
   */
  private pageLink(
    spaceId: string,
    platform: { outbound?: { markdown?: boolean } | undefined } | undefined,
  ): PageLinker | undefined {
    const origin = this.deps.webOrigin;
    if (!origin) return undefined;
    return (page) => {
      const href = new URL(pageWebAppUrl(page.id, spaceId), origin).href;
      return platform?.outbound?.markdown ? pageLink(page, href) : `${page.title} (${href})`;
    };
  }

  /** A team-chat reply's text with its pages linked where they open, then the cards it does not link. */
  private async teamChatReplyText(
    reply: TeamChatReply | undefined,
    run: { spaceId: string; bot: { name: string } },
    provider: string,
    allowSilence: boolean,
  ): Promise<string> {
    const blocks = reply?.blocks ?? [];
    const platform = await this.resolvePlatform(provider);
    const inTeamRoom = platform?.capabilities.teamRooms ?? provider === "teams";
    const link = inTeamRoom ? undefined : this.pageLink(run.spaceId, platform);
    const cards = extractText(reply?.pages ?? [], linkedPageIds([{ blocks }]), { pageLink: link });
    // A reply that only shows a page still sends it.
    const text = teamChatResponseText(blocks, run.bot.name, allowSilence || Boolean(cards));
    return [pageLinksAsTitles(text, link), cards].filter(Boolean).join("\n");
  }

  private async findExternalOrigin(sourceMessageId: string | null) {
    const { prisma } = this.deps;
    let current: string | null = sourceMessageId;
    const visited = new Set<string>();
    for (let depth = 0; current && depth <= BOT_MESSAGE_MAX_HOPS; depth += 1) {
      const source = await prisma.message.findUnique({
        where: { id: current },
        select: { replyTo: { select: { runId: true } } },
      });
      const parentRunId = source?.replyTo?.runId;
      if (!parentRunId || visited.has(parentRunId)) return null;
      visited.add(parentRunId);
      const external = await prisma.externalMessage.findUnique({
        where: { runId: parentRunId },
        select: {
          replyThreadId: true,
          externalConversation: { select: { provider: true, conversationId: true } },
        },
      });
      if (external) return external;
      const parent = await prisma.run.findUnique({
        where: { id: parentRunId },
        select: { sourceMessageId: true },
      });
      current = parent?.sourceMessageId ?? null;
    }
    return null;
  }
}

/**
 * The previous release relays a delegated reply with no outbound row and then marks the run, so
 * this release checks that marker and sets it in the transaction that records its own relay:
 * false when that release already posted the reply. The run's row lock keeps the column until
 * commit; its deferred drop first carries every marker into a row under the relay's key.
 */
async function claimPreviousReleaseRelay(
  tx: Prisma.TransactionClient,
  runId: string,
): Promise<boolean> {
  const [run] = await tx.$queryRaw<Array<{ tracked: boolean; relayed: boolean }>>`
    SELECT to_jsonb(r) ? 'teamChatMirroredAt' AS tracked,
      (to_jsonb(r) ->> 'teamChatMirroredAt') IS NOT NULL AS relayed
    FROM runs AS r WHERE r.id = ${runId} FOR UPDATE`;
  if (!run?.tracked) return true;
  if (run.relayed) return false;
  await tx.$executeRaw`UPDATE runs SET "teamChatMirroredAt" = now() AT TIME ZONE 'UTC' WHERE id = ${runId}`;
  return true;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Artifacts of the message's image and file blocks, in block order. */
function extractArtifactIds(blocks: unknown): string[] {
  if (!Array.isArray(blocks)) return [];
  return blocks.flatMap((block: { kind?: unknown; artifactId?: unknown } | null) =>
    (block?.kind === "image" || block?.kind === "file") && typeof block.artifactId === "string"
      ? [block.artifactId]
      : [],
  );
}

function textBlocks(blocks: unknown): string[] {
  if (!Array.isArray(blocks)) return [];
  return blocks.flatMap((block: { kind?: unknown; text?: unknown } | null) =>
    block?.kind === "text" && typeof block.text === "string" ? [block.text] : [],
  );
}

/** Pages the run's replies already link by name, so their cards add nothing more. */
/** The blocks that wait on the owner: a question, or a screen to take over. */
function askBlocks(message: { id: string; blocks: unknown }): MessageBlock[] {
  return storedMessageBlocks(message).filter(
    (block) => block.kind === "ask" || block.kind === "computer",
  );
}

function linkedPageIds(messages: readonly { blocks: unknown }[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages)
    for (const text of textBlocks(message.blocks)) {
      // Only links the conversion names count; one inside a code example stays as written, so a
      // page counts when fewer of its links remain after converting than were written.
      const converted = pageLinksAsTitles(text);
      const count = (source: string, link: string) => source.split(link).length - 1;
      for (const match of text.matchAll(/\]\(page:([A-Za-z0-9_-]{1,64})\)/g))
        if (count(converted, match[0]) < count(text, match[0])) ids.add(match[1]!);
    }
  return ids;
}

/**
 * The text other channels get. A page card cannot travel, so a page the reply does not name goes
 * as its title. With `asks`, for a 1:1 chat, a pending question or takeover request goes as text
 * too, so the person learns the bot is waiting on them. With `appCards`, also for a 1:1 chat, a
 * connected app's card goes as a line pointing to it in the app.
 */
function extractText(
  blocks: unknown,
  linkedPages: ReadonlySet<string>,
  options: {
    asks?: boolean;
    appCards?: boolean;
    appUrl?: string | undefined;
    pageLink?: PageLinker | undefined;
  } = {},
): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .flatMap(
      (block: { kind?: unknown; text?: unknown; pageId?: unknown; title?: unknown } | null) => {
        if (block?.kind === "text" && typeof block.text === "string")
          return [pageLinksAsTitles(block.text, options.pageLink)];
        if (block?.kind === "products") return productTextLines(block);
        if (options.asks && block?.kind === "ask") {
          const ask = chatAppAskText(block as MessageBlock, options.appUrl);
          return ask ? [ask] : [];
        }
        if (options.appCards && block?.kind === "app") return [chatAppCardText(options.appUrl)];
        if (options.asks && block?.kind === "computer") {
          const takeover = chatAppTakeoverText(block as Parameters<typeof chatAppTakeoverText>[0]);
          return takeover ? [takeover] : [];
        }
        if (
          block?.kind === "page" &&
          typeof block.title === "string" &&
          typeof block.pageId === "string" &&
          !linkedPages.has(block.pageId)
        )
          return [options.pageLink?.({ id: block.pageId, title: block.title }) ?? block.title];
        return [];
      },
    )
    .join("\n")
    .trim();
}

/** A team-chat reply's files, each its own row after its text, keyed by the artifact it sends. */
function teamChatFileRows(
  files: TeamChatReply["files"],
  baseKey: string,
  threadId: string,
): OutboundRow[] {
  return files.map(({ messageId, artifactId }) => ({
    idempotencyKey: `${baseKey}:file:${artifactId}`,
    kind: "team",
    threadId,
    body: "",
    sourceMessageId: messageId,
  }));
}

/** Telegram Business thread ids take the form `<provider>:biz:<connectionId>:<chatId>`. */
function isTelegramBusinessConversation(conversationId: string): boolean {
  const parts = conversationId.split(":");
  return parts.length === 4 && parts[1] === "biz";
}
