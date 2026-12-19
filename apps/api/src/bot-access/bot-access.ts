import { randomUUID } from "node:crypto";
import { createRouterClient, ORPCError, onError } from "@orpc/server";
import type { JobPublisher } from "@rakazo/adapter-kit";
import { taskCallbackJob } from "@rakazo/adapter-kit";
import {
  apiKeyStillGrants,
  assertCallbackUrl,
  readPublicTask,
  taskCallbackSecret,
} from "@rakazo/adapters";
import type { Auth } from "@rakazo/auth";
import type { McpOAuthGrant } from "@rakazo/auth/mcp-oauth";
import type {
  Actor,
  ChatHistoryQuery,
  MessageBlock,
  PublicBot,
  PublicChatMessage,
  PublicChatMessageList,
  PublicTask,
  ThreadMessage,
} from "@rakazo/contracts";
import { AGENT_IMPORT_ASK_ACTION_ID, taskSettled } from "@rakazo/contracts";
import {
  askOptionLetter,
  ClientError,
  deadlineSignal,
  isDeliveryMessage,
  isPeerReceiptBlocks,
  isQuestionAskBlock,
  isSecretAskBlock,
  resolveAskChoice,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  assertSpaceNotPaused,
  isOwnerRole,
  runAsSystem,
  runAsTenant,
  SpacePausedError,
  spacePaused,
  visibleBotWhere,
} from "@rakazo/db";
import { clientErrorStatus } from "../client-error-status.js";
import type { createRouter } from "../router.js";
import { handleRpcError } from "../rpc-errors.js";
import { loadMessagePage, loadMessagesByIds } from "../threads/thread-message-pages.js";
import { ownSentTask, TASK_EVENTS } from "../threads/thread-send.js";

/** Live task streams and waits one key may hold open in one process. */
export const MAX_OPEN_FOLLOWS_PER_KEY = 20;

/** The person a request's API key acts for. */
export type KeyCaller = { userId: string; email: string; keyId: string };
export type BotCaller = KeyCaller | McpOAuthGrant;

/** Why a request was refused before it reached a bot, answered as each surface's own error. */
export class ApiKeyRefusal extends ClientError {
  constructor(
    kind: "UNAUTHORIZED" | "TOO_MANY_REQUESTS",
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(kind, message);
  }
}

/** The key a request presents: `Authorization: Bearer <key>`, as OpenAI clients send it. */
export function presentedApiKey(headers: Headers): string | null {
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(headers.get("authorization") ?? "")?.[1];
  return bearer ?? headers.get("x-api-key")?.trim() ?? null;
}

type HistoryCursor = {
  v: 1;
  threadId: string;
  seq: number;
  kind: "message" | "event";
  /** 事件游标签发时的历史清理水位；用于识别已被保留策略或清空删除的本地消息。 */
  prunedUpTo?: number | null;
};

/** `Message.seq` and `Event.seq` are PostgreSQL 32-bit integers. */
const MAX_MESSAGE_SEQ = 2_147_483_647;

function encodeHistoryCursor(
  threadId: string,
  seq: number,
  kind: HistoryCursor["kind"],
  prunedUpTo: number | null = null,
): string {
  const cursor: HistoryCursor = {
    v: 1,
    threadId,
    seq,
    kind,
    ...(kind === "event" ? { prunedUpTo } : {}),
  };
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeHistoryCursor(raw: string): HistoryCursor {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new ClientError("BAD_REQUEST", "Invalid cursor");
  }
  const cursor = value as Partial<Record<keyof HistoryCursor, unknown>> | null;
  const kind =
    cursor?.kind === "event"
      ? "event"
      : cursor?.kind === "message" || !cursor?.kind
        ? "message"
        : null;
  const prunedUpTo = cursor?.prunedUpTo;
  if (
    !cursor ||
    cursor.v !== 1 ||
    typeof cursor.threadId !== "string" ||
    typeof cursor.seq !== "number" ||
    !Number.isSafeInteger(cursor.seq) ||
    cursor.seq < 0 ||
    cursor.seq > MAX_MESSAGE_SEQ ||
    kind === null ||
    (prunedUpTo !== undefined &&
      prunedUpTo !== null &&
      (typeof prunedUpTo !== "number" ||
        !Number.isSafeInteger(prunedUpTo) ||
        prunedUpTo < 0 ||
        prunedUpTo > MAX_MESSAGE_SEQ))
  )
    throw new ClientError("BAD_REQUEST", "Invalid cursor");
  return {
    v: 1,
    threadId: cursor.threadId,
    seq: cursor.seq,
    kind,
    ...(kind === "event" ? { prunedUpTo: typeof prunedUpTo === "number" ? prunedUpTo : null } : {}),
  };
}

/** The visible option labels and chosen label of an ordinary question card, never a secret. */
function publicAskText(block: Extract<MessageBlock, { kind: "ask" }>): string | null {
  if (isSecretAskBlock(block) || !isQuestionAskBlock(block)) return null;
  const actions = block.actions?.filter((action) => action.id !== AGENT_IMPORT_ASK_ACTION_ID);
  const answer =
    block.status === "answered" && !block.dismissed && !block.expired ? block.answer : undefined;
  const chosen = answer ? resolveAskChoice(answer, actions) : undefined;
  const lines = (actions ?? []).map(
    (action, index) =>
      `- ${askOptionLetter(index)}. ${action.label}${action.id === chosen?.id ? " ✓" : ""}`,
  );
  // A typed answer with its own message is already in the transcript.
  if (answer && !chosen && !block.answerMessageId) lines.push(answer);
  return lines.length ? lines.join("\n") : null;
}

/** The public message projection: text and attachments, without system or tool-internal blocks. */
function publicChatMessage(
  message: ThreadMessage,
  bot: { id: string; name: string },
  caller: BotCaller,
  taskIds: Map<string, string>,
): PublicChatMessage | null {
  if (message.role === "system") return null;
  if (isDeliveryMessage(message.blocks) || isPeerReceiptBlocks(message.blocks)) return null;
  const channel = message.blocks.find((block) => block.kind === "channel_message");
  const text = message.blocks
    .flatMap((block) => {
      if (block.kind === "text") return [block.text];
      if (block.kind === "ask") {
        const choices = publicAskText(block);
        return choices ? [block.text, choices] : [block.text];
      }
      if (block.kind === "tool_question")
        return [`${block.question.source}: ${block.question.message}`];
      if (block.kind === "channel_message" && message.role === "user") return [block.text];
      return [];
    })
    .join("\n\n");
  const attachments = message.blocks.flatMap((block) => {
    if (block.kind === "file")
      return [
        {
          id: block.artifactId,
          name: block.name,
          content_type: block.mimeType,
          size: block.size,
        },
      ];
    if (block.kind === "image")
      return [{ id: block.artifactId, name: block.name, content_type: block.mimeType }];
    return [];
  });
  if (!text && attachments.length === 0) return null;
  const author = message.author
    ? {
        id: message.author.id,
        name: message.author.name,
        self: message.author.id === caller.userId,
      }
    : channel
      ? { name: channel.fromLabel }
      : {};
  return {
    id: message.id,
    object: "message",
    role: message.role === "bot" ? "assistant" : "user",
    text,
    created_at: message.createdAt,
    task_id: message.runId ? (taskIds.get(message.runId) ?? null) : null,
    sender:
      message.role === "bot"
        ? { type: "bot", id: bot.id, name: bot.name }
        : { type: "person", ...author },
    attachments,
  };
}

/**
 * How a public API surface answers a failure: a refusal the caller can act on keeps its status
 * and message; anything else is a server error, which propagates to be logged.
 */
export function publicApiFailure(
  error: unknown,
): { status: number; message: string; retryAfterSeconds?: number } | null {
  if (error instanceof ApiKeyRefusal)
    return {
      status: clientErrorStatus(error.kind),
      message: error.message,
      retryAfterSeconds: error.retryAfterSeconds,
    };
  if (error instanceof ClientError)
    return { status: clientErrorStatus(error.kind), message: error.message };
  if (error instanceof ORPCError && (error.status < 500 || error.status === 503))
    return { status: error.status, message: error.message };
  return null;
}

export type BotAccessDeps = {
  prisma: PrismaClient;
  auth: Pick<Auth, "verifyApiKey">;
  router: ReturnType<typeof createRouter>;
  jobs: Pick<JobPublisher, "enqueue" | "enqueueIn">;
  /** Derives each callback's signing secret; see `taskCallbackRootKey`. */
  taskCallbackRootKey: string;
};

/**
 * What an API key can do with the bots its person can use. Every bot action goes through the
 * app's own procedures as that person, in the Space the bot is in, so a key sees exactly what
 * its person sees and a turn runs the way a message from the app does.
 */
export function createBotAccess(deps: BotAccessDeps) {
  const { prisma } = deps;
  // Live follows each key holds in this process; each one listens and rechecks its key.
  const openFollows = new Map<string, number>();
  /** Checked before a message is sent too, so a refused follow never leaves a turn behind. */
  const followKey = (caller: BotCaller) =>
    "keyId" in caller ? caller.keyId : JSON.stringify([caller.userId, caller.clientId]);
  const assertCanFollow = (caller: BotCaller) => {
    if ((openFollows.get(followKey(caller)) ?? 0) >= MAX_OPEN_FOLLOWS_PER_KEY)
      throw new ClientError("TOO_MANY_REQUESTS", "Too many open streams for this API key");
  };
  const releaseFollow = (keyId: string) => {
    const open = (openFollows.get(keyId) ?? 1) - 1;
    if (open > 0) openFollows.set(keyId, open);
    else openFollows.delete(keyId);
  };

  async function authenticate(headers: Headers): Promise<KeyCaller> {
    const key = presentedApiKey(headers);
    if (!key) throw new ApiKeyRefusal("UNAUTHORIZED", "Missing API key");
    const verified = await deps.auth.verifyApiKey(key);
    if (!verified.ok) {
      if (verified.reason === "rate_limited")
        throw new ApiKeyRefusal(
          "TOO_MANY_REQUESTS",
          "Too many requests for this API key",
          Math.max(1, Math.ceil(verified.retryAfterMs / 1000)),
        );
      throw new ApiKeyRefusal("UNAUTHORIZED", "Invalid API key");
    }
    const user = await prisma.user.findUnique({
      where: { id: verified.userId },
      select: { email: true, deactivatedAt: true },
    });
    // The directory turned the account off: its keys stop with its sessions.
    if (!user || user.deactivatedAt) throw new ApiKeyRefusal("UNAUTHORIZED", "Invalid API key");
    return { userId: verified.userId, email: user.email, keyId: verified.keyId };
  }

  /** The member the caller is in a Space, or nothing once they left it or it is being deleted. */
  async function memberActor(caller: BotCaller, spaceId: string): Promise<Actor | null> {
    const membership = await prisma.spaceMember.findFirst({
      where: { userId: caller.userId, spaceId, space: { deletingAt: null } },
      select: { spaceId: true },
    });
    return membership
      ? { userId: caller.userId, spaceId, email: caller.email, isDeploymentOwner: false }
      : null;
  }

  async function stillGrants(caller: BotCaller, spaceId: string) {
    if ("keyId" in caller) {
      return apiKeyStillGrants(prisma, {
        keyId: caller.keyId,
        userId: caller.userId,
        spaceId,
      });
    }
    return (
      (await caller.stillActive()) &&
      Boolean(await memberActor(caller, spaceId)) &&
      !(await spacePaused(prisma, spaceId))
    );
  }

  function client(caller: BotCaller, actor: Actor, signal?: AbortSignal) {
    return createRouterClient(deps.router, {
      // Domain errors become the same answers the app's own requests get.
      interceptors: [onError((error, { path }) => handleRpcError(error, path, signal))],
      context: {
        actor,
        signal,
        // A long wait ends when the key is revoked, the account is turned off or the person
        // leaves the Space.
        stillAuthorized: () => stillGrants(caller, actor.spaceId),
      },
    });
  }

  async function spaceActors(caller: BotCaller) {
    const memberships = await prisma.spaceMember.findMany({
      where: { userId: caller.userId, space: { deletingAt: null } },
      orderBy: [{ space: { isDefault: "desc" } }, { createdAt: "asc" }],
      select: { spaceId: true, role: true, space: { select: { name: true, pausedAt: true } } },
    });
    return memberships.map(({ spaceId, role, space }) => ({
      actor: { userId: caller.userId, spaceId, email: caller.email, isDeploymentOwner: false },
      spaceName: space.name,
      paused: Boolean(space.pausedAt),
      isOwner: Boolean(role && isOwnerRole(role)),
    }));
  }

  /** The bots of the caller's Spaces that are not paused. */
  async function listBots(caller: BotCaller): Promise<Array<PublicBot & { actor: Actor }>> {
    const spaces = (await spaceActors(caller)).filter((space) => !space.paused);
    const listed = await Promise.all(
      spaces.map(async ({ actor, spaceName }) =>
        (await client(caller, actor).bots.list()).map((bot) => ({
          id: bot.id,
          name: bot.name,
          space: { id: actor.spaceId, name: spaceName },
          actor,
        })),
      ),
    );
    return listed.flat();
  }

  /** A bot by id, or by a name only one of the caller's bots has. */
  async function resolveBot(caller: BotCaller, ref: string) {
    const bots = await listBots(caller);
    const byId = bots.find((bot) => bot.id === ref);
    if (byId) return byId;
    const named = bots.filter((bot) => bot.name.toLowerCase() === ref.toLowerCase());
    if (named.length === 1) return named[0]!;
    if (named.length > 1)
      throw new ClientError("BAD_REQUEST", "More than one bot has that name; use its id");
    const paused = (await spaceActors(caller)).filter((space) => space.paused);
    if (paused.length) {
      const ownerSpaceIds = paused.filter((space) => space.isOwner).map((s) => s.actor.spaceId);
      const memberSpaceIds = paused.filter((space) => !space.isOwner).map((s) => s.actor.spaceId);
      const pausedVisible = await runAsSystem("find a bot in a paused Space", () =>
        prisma.bot.count({
          where: {
            AND: [
              { OR: [{ id: ref }, { name: { equals: ref, mode: "insensitive" } }] },
              {
                OR: [
                  ...(ownerSpaceIds.length > 0 ? [{ spaceId: { in: ownerSpaceIds } }] : []),
                  ...(memberSpaceIds.length > 0
                    ? [
                        {
                          spaceId: { in: memberSpaceIds },
                          AND: [visibleBotWhere(caller.userId, false)],
                        },
                      ]
                    : []),
                ],
              },
            ],
          },
        }),
      );
      if (pausedVisible) throw new SpacePausedError();
    }
    throw new ClientError("NOT_FOUND", "No bot with that id or name");
  }

  /**
   * One page of the caller's conversation with a bot. Reading resolves the existing shared
   * or private thread without creating one, then uses a bounded ordinary page loader.
   */
  async function listBotMessages(
    caller: BotCaller,
    spaceId: string,
    botId: string,
    query: ChatHistoryQuery,
  ): Promise<PublicChatMessageList> {
    if (query.before && query.after)
      throw new ClientError("BAD_REQUEST", "Use before or after, not both");
    const cursor = query.before
      ? decodeHistoryCursor(query.before)
      : query.after
        ? decodeHistoryCursor(query.after)
        : undefined;
    if (query.before && cursor?.kind === "event")
      throw new ClientError("BAD_REQUEST", "Use a message cursor with before");
    if (query.after && cursor?.kind === "message")
      throw new ClientError("BAD_REQUEST", "Use latest_cursor with after");
    const actor: Actor = {
      userId: caller.userId,
      spaceId,
      email: caller.email,
      isDeploymentOwner: false,
    };
    return runAsTenant(actor, () =>
      prisma.$transaction(
        async (tx) => {
          // 同一次可重复读快照内解析成员、暂停、机器人、会话与历史，避免请求中途撤销权限。
          const membership = await tx.spaceMember.findFirst({
            where: { userId: caller.userId, spaceId, space: { deletingAt: null } },
            select: { role: true, space: { select: { pausedAt: true } } },
          });
          if (!membership) throw new ClientError("NOT_FOUND", "No Space with that id");
          if (membership.space.pausedAt) throw new SpacePausedError();
          const spaceOwner = isOwnerRole(membership.role);
          const bot = await tx.bot.findFirst({
            where: {
              id: botId,
              spaceId,
              archivedAt: null,
              AND: [visibleBotWhere(caller.userId, spaceOwner)],
            },
            select: { id: true, name: true, conversationMode: true },
          });
          if (!bot) throw new ClientError("NOT_FOUND", "No bot with that id");
          const thread = await tx.thread.findFirst({
            where: {
              spaceId,
              ...(bot.conversationMode === "private"
                ? { memberBotId: botId, memberUserId: caller.userId }
                : { botId }),
            },
            select: { id: true, historyPrunedUpToSeq: true },
          });
          if (!thread) {
            if (cursor) throw new ClientError("NOT_FOUND", "No conversation with that bot");
            return {
              object: "list" as const,
              data: [],
              has_more: false,
              next_cursor: null,
              latest_cursor: null,
              reset: false,
            };
          }
          if (cursor && cursor.threadId !== thread.id)
            throw new ClientError("BAD_REQUEST", "Cursor does not belong to this conversation");
          const prunedUpTo = thread.historyPrunedUpToSeq ?? null;

          let messages: ThreadMessage[];
          let hasMore: boolean;
          let nextCursor: string | null;
          let latestCursor: string | null;
          let reset = false;
          if (query.after) {
            const staleCursor =
              cursor?.kind === "event" && (cursor.prunedUpTo ?? null) !== prunedUpTo;
            if (staleCursor) {
              // 保留策略或清空删过消息：丢弃本地记录并从最新一页重新开始，避免漏掉仍存活但早于游标的消息。
              const eventHead = await tx.event.findFirst({
                where: { threadId: thread.id },
                orderBy: { seq: "desc" },
                select: { seq: true },
              });
              const page = await loadMessagePage(
                tx,
                thread.id,
                undefined,
                query.limit,
                undefined,
                false,
                false,
                true,
              );
              messages = page.messages;
              hasMore = page.olderCursor != null;
              nextCursor =
                page.olderCursor != null
                  ? encodeHistoryCursor(thread.id, page.olderCursor, "message")
                  : null;
              latestCursor = encodeHistoryCursor(
                thread.id,
                eventHead?.seq ?? cursor?.seq ?? 0,
                "event",
                prunedUpTo,
              );
              reset = true;
            } else {
              // A change event names a message whose current row must be re-read: a chart can turn
              // into an image at the same message sequence, so a message-sequence cursor would miss it.
              const afterSeq = cursor?.seq ?? 0;
              const events = await tx.event.findMany({
                where: {
                  threadId: thread.id,
                  seq: { gt: afterSeq },
                  type: {
                    in: ["thread.message.created", "thread.message.updated", "thread.cleared"],
                  },
                },
                orderBy: { seq: "asc" },
                take: query.limit + 1,
                select: { seq: true, type: true, payload: true },
              });
              hasMore = events.length > query.limit;
              const pageEvents = events.slice(0, query.limit);
              const lastClear = pageEvents.findLastIndex(
                (event) => event.type === "thread.cleared",
              );
              reset = lastClear >= 0;
              const messageIds = [
                ...new Set(
                  (reset ? pageEvents.slice(lastClear + 1) : pageEvents).flatMap((event) => {
                    const payload = event.payload as { messageId?: unknown } | null;
                    return typeof payload?.messageId === "string" ? [payload.messageId] : [];
                  }),
                ),
              ];
              messages = await loadMessagesByIds(tx, thread.id, messageIds);
              const snapshotHead =
                pageEvents.length === 0
                  ? await tx.event.findFirst({
                      where: { threadId: thread.id },
                      orderBy: { seq: "desc" },
                      select: { seq: true },
                    })
                  : null;
              // 空轮询推进到本快照中的最新事件，避免反复扫描游标后无关事件。
              const lastEventSeq =
                pageEvents.at(-1)?.seq ?? Math.max(cursor?.seq ?? 0, snapshotHead?.seq ?? 0);
              nextCursor =
                hasMore && pageEvents.at(-1)
                  ? encodeHistoryCursor(thread.id, pageEvents.at(-1)!.seq, "event", prunedUpTo)
                  : null;
              latestCursor =
                pageEvents.length > 0 || snapshotHead || cursor
                  ? encodeHistoryCursor(thread.id, lastEventSeq, "event", prunedUpTo)
                  : null;
            }
          } else {
            // The change position is read before the page so an update during the request is not
            // folded into the cursor and then skipped.
            const eventHead = await tx.event.findFirst({
              where: { threadId: thread.id },
              orderBy: { seq: "desc" },
              select: { seq: true },
            });
            const page = await loadMessagePage(
              tx,
              thread.id,
              cursor?.seq,
              query.limit,
              undefined,
              false,
              false,
              true,
            );
            messages = page.messages;
            hasMore = page.olderCursor != null;
            nextCursor =
              page.olderCursor != null
                ? encodeHistoryCursor(thread.id, page.olderCursor, "message")
                : null;
            latestCursor =
              !query.before && eventHead
                ? encodeHistoryCursor(thread.id, eventHead.seq, "event", prunedUpTo)
                : null;
          }

          const runIds = [
            ...new Set(messages.flatMap((message) => (message.runId ? [message.runId] : []))),
          ];
          const runs = runIds.length
            ? await tx.run.findMany({
                where: { id: { in: runIds }, spaceId: actor.spaceId },
                select: { id: true, taskId: true, userId: true },
              })
            : [];
          const taskIds = new Map(
            runs.flatMap((run) =>
              run.userId === caller.userId && run.taskId ? [[run.id, run.taskId] as const] : [],
            ),
          );
          const data = messages.flatMap((message) => {
            const projected = publicChatMessage(message, bot, caller, taskIds);
            return projected ? [projected] : [];
          });
          return {
            object: "list" as const,
            data,
            has_more: hasMore,
            next_cursor: nextCursor,
            latest_cursor: latestCursor,
            reset,
          };
        },
        { isolationLevel: "RepeatableRead" },
      ),
    );
  }

  /** The task's Space as its owner's member, found by a narrow lookup that spans Spaces. */
  async function taskActor(caller: BotCaller, taskId: string) {
    const task = await runAsSystem("find the Space of an API caller's task", () =>
      prisma.task.findFirst({
        where: { id: taskId, userId: caller.userId },
        select: { spaceId: true, botId: true },
      }),
    );
    const actor = task && (await memberActor(caller, task.spaceId));
    if (!task || !actor) throw new ClientError("NOT_FOUND", "No task with that id");
    await assertSpaceNotPaused(prisma, actor.spaceId);
    return { actor, botId: task.botId };
  }

  async function readTask(actor: Actor, taskId: string, beforeSeq?: number): Promise<PublicTask> {
    const task = await runAsTenant(actor, () =>
      readPublicTask(prisma, { taskId, userId: actor.userId, spaceId: actor.spaceId }, beforeSeq),
    );
    if (!task) throw new ClientError("NOT_FOUND", "No task with that id");
    return task;
  }

  async function ownTaskId(
    actor: Actor,
    sent: { threadId: string; clientNonce: string; taskId: string },
  ): Promise<{ taskId: string; seq: number | undefined }> {
    const own = await runAsTenant(actor, () => ownSentTask(prisma, actor, sent));
    if (!own)
      throw new ClientError(
        "CONFLICT",
        "The bot is busy with someone else's request. Your message is in its chat, so do not send it again",
      );
    return own;
  }

  /** Sends one message to a bot's chat, as the person would from the app. */
  async function send(caller: BotCaller, actor: Actor, botId: string, text: string) {
    const rpc = client(caller, actor);
    // Read before sending, so a follower sees every event the turn writes.
    const { threadId, cursor } = await rpc.threads.head({ botId });
    const clientNonce = `api:${randomUUID()}`;
    const sent = await rpc.threads.send({ botId, text, clientNonce });
    const own = await ownTaskId(actor, { threadId, clientNonce, taskId: sent.taskId });
    return { taskId: own.taskId, messageSeq: own.seq, cursor };
  }

  /**
   * Reports a task to `url`; the job commits with the row, so a stopped process loses nothing. It
   * looks at once, since a turn may have ended before the row existed for its end to find.
   */
  async function watchTask(keyId: string, actor: Actor, taskId: string, url: string) {
    await runAsTenant(actor, () =>
      prisma.$transaction(async (tx) => {
        await tx.taskCallback.upsert({
          where: { taskId },
          create: {
            taskId,
            url,
            spaceId: actor.spaceId,
            userId: actor.userId,
            issuerKeyId: keyId,
          },
          // A new address or key starts fresh, so its receiver hears the current state too.
          update: { url, issuerKeyId: keyId, deliveredRunId: null, deliveredStatus: null },
        });
        await deps.jobs.enqueueIn(tx, taskCallbackJob(taskId, new Date()));
      }),
    );
  }

  async function createTask(
    caller: BotCaller,
    input: { bot: string; text: string; callbackUrl?: string },
  ) {
    const keyId = "keyId" in caller ? caller.keyId : null;
    if (input.callbackUrl && !keyId)
      throw new ClientError("BAD_REQUEST", "Task callbacks require an API key");
    if (input.callbackUrl) await assertCallbackUrl(input.callbackUrl);
    const bot = await resolveBot(caller, input.bot);
    const { taskId, messageSeq, cursor } = await send(caller, bot.actor, bot.id, input.text);
    if (input.callbackUrl && keyId) await watchTask(keyId, bot.actor, taskId, input.callbackUrl);
    return {
      task: await readTask(bot.actor, taskId),
      // What the task said before this message, when the message joined a task already going.
      earlierOutput:
        messageSeq === undefined ? "" : (await readTask(bot.actor, taskId, messageSeq)).output,
      actor: bot.actor,
      cursor,
      callbackSecret:
        input.callbackUrl && keyId
          ? taskCallbackSecret(deps.taskCallbackRootKey, keyId, input.callbackUrl)
          : undefined,
    };
  }

  /**
   * A follow-up in the task's chat; it answers a question the task is waiting on. Once the task
   * has ended, the follow-up starts a new one, which is returned and reported to the same address.
   */
  async function sendToTask(caller: BotCaller, taskId: string, text: string) {
    const { actor, botId } = await taskActor(caller, taskId);
    const sent = await send(caller, actor, botId, text);
    const [callback, joined] = await runAsTenant(actor, () =>
      Promise.all(
        [taskId, sent.taskId].map((id) =>
          prisma.taskCallback.findUnique({
            where: { taskId: id },
            select: { url: true, issuerKeyId: true },
          }),
        ),
      ),
    );
    if (callback && sent.taskId === taskId) {
      // The same task goes on: its callback checks again now.
      await deps.jobs.enqueue(taskCallbackJob(taskId, new Date()));
    } else if (callback && !joined) {
      // A new task, signed as before with the key that asked for the first callback. A task
      // that already reports somewhere keeps its own address.
      await watchTask(callback.issuerKeyId, actor, sent.taskId, callback.url);
    }
    return { task: await readTask(actor, sent.taskId), actor, cursor: sent.cursor };
  }

  async function getTask(caller: BotCaller, taskId: string) {
    const { actor, botId } = await taskActor(caller, taskId);
    // A settled task is never followed, so it needs no cursor and stays readable once its bot
    // is archived.
    const settled = await readTask(actor, taskId);
    if (taskSettled(settled.status)) return { task: settled, actor, cursor: 0 };
    const { cursor } = await client(caller, actor).threads.head({ botId });
    return { task: await readTask(actor, taskId), actor, cursor };
  }

  /**
   * The task each time it reads differently, ending once it settles. Follows the chat's own
   * live events from `cursor`; `null` marks a quiet stretch so a stream can keep its connection.
   */
  async function* followTask(
    caller: BotCaller,
    start: { task: PublicTask; actor: Actor; cursor: number },
    signal?: AbortSignal,
  ): AsyncGenerator<PublicTask | null> {
    let last = start.task;
    yield last;
    if (taskSettled(last.status)) return;
    assertCanFollow(caller);
    const key = followKey(caller);
    openFollows.set(key, (openFollows.get(key) ?? 0) + 1);
    const events = await client(caller, start.actor, signal)
      .threads.subscribe({ botId: last.bot_id, cursor: start.cursor })
      .catch((error: unknown) => {
        releaseFollow(key);
        throw error;
      });
    try {
      for await (const event of events) {
        if (event.type === "heartbeat") {
          yield null;
          continue;
        }
        if (!TASK_EVENTS.has(event.type)) continue;
        const next = await readTask(start.actor, last.id);
        if (
          next.output === last.output &&
          next.status === last.status &&
          next.question === last.question
        )
          continue;
        last = next;
        yield last;
        if (taskSettled(last.status)) return;
      }
    } finally {
      releaseFollow(key);
      await events.return?.();
    }
  }

  /** The task once it settles, or as it reads when `waitMs` runs out. */
  async function waitForTask(
    caller: BotCaller,
    start: { task: PublicTask; actor: Actor; cursor: number },
    waitMs: number,
    parent?: AbortSignal,
  ): Promise<PublicTask> {
    let last = start.task;
    if (waitMs <= 0 || taskSettled(last.status)) return last;
    const signal = deadlineSignal(waitMs, parent);
    try {
      for await (const task of followTask(caller, start, signal)) if (task) last = task;
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    // The wait may end just as access does; the snapshot goes only to a caller still allowed it.
    if (!(await stillGrants(caller, start.actor.spaceId)))
      throw new ApiKeyRefusal("UNAUTHORIZED", "Access has expired");
    return last;
  }

  return {
    assertCanFollow,
    authenticate,
    listBots,
    resolveBot,
    listBotMessages,
    createTask,
    sendToTask,
    getTask,
    followTask,
    waitForTask,
  };
}

export type BotAccess = ReturnType<typeof createBotAccess>;
