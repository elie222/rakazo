import type { MessageReaction, RpcOutput } from "@rakazo/contracts";
import {
  MAX_REPLY_QUOTES,
  MessageBlock,
  REPLY_QUOTE_COMMENT_MAX_LENGTH,
  truncateReplyQuote,
} from "@rakazo/contracts";
import { sideChatQuestion } from "@rakazo/core/composer-slash";
import {
  importSetupStateInput,
  isImportSetupComplete,
  isImportSetupDone,
} from "@rakazo/core/import-setup";
import type { LiveThreadMessage, ThreadSnapshotEvent } from "@rakazo/core/live-thread";
import {
  appendNewerThreadPage,
  applyThreadSendReceipt,
  forwardProbeAfterPage,
  leaveThreadWindow,
  mergeThreadSnapshot,
  needsThreadSnapshotAfterEvent,
  openThreadWindow,
  prependThreadHistoryPage,
  recordThreadImageSkips,
  reduceThreadSnapshot,
  rememberTerminalRun,
} from "@rakazo/core/live-thread";
import { pageReply } from "@rakazo/core/page-links";
import {
  isPendingTakeoverComputer,
  isSecretAskBlock,
  MESSAGE_REACTIONS,
} from "@rakazo/core/thread-cards";
import { isRetiredImportSetup } from "@rakazo/core/tool-activity";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Overlay, Result, Sources, Store } from "../../app.contract.d.ts";
import type { LiveEnd } from "../api/client.ts";
import { ApiError, KEPT, Refusal, reply, rethrowBake, rpc, rpcStream } from "../api/client.ts";
import { readProfile } from "../auth/session.ts";
import { DECLINE, DISMISS, secretAnswer, secretRefusal, toolQuestionAnswer } from "./ask-forms.ts";
import {
  chatSendScope,
  keepFile,
  keepPictures,
  releaseComposerFiles,
  upload,
} from "./attachments.ts";
import { answerCard, beginCardSignIn, checkCardSignIn } from "./card-actions.ts";
import { computerCardBot } from "./card-rows.ts";
import { draftSideChats, sentDraft } from "./drafts.ts";
import { withoutFlattenedListMarkers } from "./markdown-lists.ts";
import { messageMentions } from "./mentions.ts";
import { peerChat } from "./peer-chat.ts";
import { uploadSelection } from "./point-ask.ts";
import {
  blankRow,
  locateMessageRow,
  missingPictures,
  replyTargetLabel,
  rowBlock,
  threadView,
} from "./thread-rows.ts";
import type { OpenThread } from "./thread-store.ts";
import {
  invalidateThreadHistory,
  openThread,
  rememberViewer,
  sideThreadId,
  threadTarget,
  viewer,
} from "./thread-store.ts";

type Thread = Result<"thread">;

let composers = 0;

/** `Live.status` once the snapshot is read and the stream can open. */
const READY_TO_OPEN = -1;

function leaveHistory(thread: OpenThread): void {
  thread.historyEpoch += 1;
  if (!thread.snapshot || thread.newerCursor === null) return;
  thread.snapshot = leaveThreadWindow(thread.snapshot, thread.newerCursor);
  thread.newerCursor = null;
  thread.newerProbe = undefined;
  thread.seq += 1;
}

/** Preserve messages changed by the live stream while a page was in flight. */
function preserveLivePageChanges(
  page: RpcOutput<"threads/messages">,
  before: readonly LiveThreadMessage[],
  current: readonly LiveThreadMessage[],
): RpcOutput<"threads/messages"> {
  if (before === current) return page;
  const previous = new Map(before.map((message) => [message.id, message]));
  const latest = new Map(current.map((message) => [message.id, message]));
  return {
    ...page,
    messages: page.messages.map((message) => {
      const live = latest.get(message.id);
      if (!live || live === previous.get(message.id)) return message;
      return { ...message, ...live, threadId: message.threadId, seq: message.seq };
    }),
  };
}

/** Without it the transcript still reads; only a retry, which needs to be yours, is not offered. */
async function readViewer(store: Store): Promise<void> {
  if (viewer()) return;
  try {
    rememberViewer((await readProfile(store)).userId);
  } catch (error) {
    rethrowBake(error);
  }
}

async function readSnapshot(
  store: Store,
  kind: string,
  id: string,
  thread: OpenThread,
): Promise<void> {
  const request = ++thread.snapshotRequest;
  const cleared = thread.cleared;
  const space = store.get(KEPT.space);
  const [next] = await Promise.all([
    rpc(store, "threads/get", threadTarget(kind, id), { space }),
    readViewer(store),
  ]);
  if (thread.cleared !== cleared) return;
  const side = sideThreadId(kind);
  if (side && (next.threadId !== side || next.botId !== id || next.groupId))
    throw new Refusal("This side chat is no longer available.");
  // Pages the reader already loaded stay; a snapshot older than what the events built is dropped.
  const previous = thread.snapshot;
  const groupChange = thread.groupChange;
  // A thread read already in flight cannot undo a group change the server has accepted.
  const group = groupChange && request <= groupChange.request ? groupChange.fields : undefined;
  if (!group) thread.groupChange = undefined;
  thread.snapshot = mergeThreadSnapshot(
    previous,
    { ...next, ...group, spaceId: next.spaceId ?? space ?? previous?.spaceId },
    true,
    thread.newerCursor,
  );
  if (thread.snapshot !== previous) thread.snapshotResponse = request;
  thread.stale = false;
  thread.seq += 1;
}

const snapshotReads = new Map<OpenThread, { cleared: number; read: Promise<void> }>();

/**
 * Share the snapshot read between the transcript, stream, and picture loader. A read that started
 * before the chat was cleared is not shared: a new one asks for what the chat holds now.
 */
async function fresh(store: Store, kind: string, id: string, thread: OpenThread): Promise<void> {
  if (thread.snapshot && !thread.stale) return;
  let pending = snapshotReads.get(thread);
  if (!pending || pending.cleared !== thread.cleared) {
    const started = {
      cleared: thread.cleared,
      read: readSnapshot(store, kind, id, thread).finally(() => {
        if (snapshotReads.get(thread) === started) snapshotReads.delete(thread);
      }),
    };
    pending = started;
    snapshotReads.set(thread, started);
  }
  await pending.read;
}

const live = (thread: OpenThread) => ({
  seq: thread.seq,
  connected: thread.connected,
  status: thread.endStatus,
});

/** The card a row draws: its chat, message and block. */
function findRowCard(store: Store, kind: string, id: string, rowId: string) {
  const thread = openThread(kind, id);
  const { messageId, index } = rowBlock(rowId);
  const message = thread.snapshot?.messages.find((entry) => entry.id === messageId);
  const block = message?.blocks[index];
  if (!message || !block) return;
  return {
    store,
    kind,
    id,
    thread,
    message,
    block,
    rowId,
    threadId: message.threadId ?? thread.snapshot?.threadId ?? "",
  };
}

function rowCard(store: Store, kind: string, id: string, rowId: string) {
  const card = findRowCard(store, kind, id, rowId);
  if (!card) throw new Refusal("This question is no longer here.");
  return card;
}

async function readSetupMarks(store: Store, kind: string, id: string, rowId: string) {
  const thread = openThread(kind, id);
  const { messageId, index } = rowBlock(rowId);
  const message = thread.snapshot?.messages.find((entry) => entry.id === messageId);
  const parsed = MessageBlock.safeParse(message?.blocks[index]);
  const botId = message?.botId ?? (kind === "bot" ? id : "");
  const empty = { rowId, complete: false, done: [] };
  if (!parsed.success || parsed.data.kind !== "import_setup" || !botId) return empty;
  const block = parsed.data;
  if (isRetiredImportSetup(block)) return empty;

  const state = await bestEffort(
    "import setup state",
    rpc(store, "bots/importSetupState", importSetupStateInput(botId, block), {
      space: thread.snapshot?.spaceId,
    }),
  );
  if (!state) return empty;
  return {
    rowId,
    complete: isImportSetupComplete(block, state),
    done: block.items.flatMap((item, i) => (isImportSetupDone(item, state) ? [i] : [])),
  };
}

async function startSideChat(
  store: Store,
  botId: string,
  parent: string,
  messageId: string,
  clientNonce: string,
) {
  const snapshot = openThread("bot", botId).snapshot;
  if (!messageId) throw new Refusal("Send a message before starting a side chat.");
  if (
    !snapshot ||
    snapshot.threadId !== parent ||
    !snapshot.messages.some((m) => m.id === messageId)
  )
    throw new Refusal("Open the original chat and try again.");
  const { id } = await rpc(store, "threads/startSideChat", { botId, messageId, clientNonce });
  return id;
}

export const threadSources: Pick<
  Sources,
  | "thread"
  | "threadLive"
  | "sideChats"
  | "startSideChat"
  | "composerIdentity"
  | "quoteSelection"
  | "sendMessage"
  | "replyTarget"
  | "reactToMessage"
  | "skipThreadImage"
  | "loadOlder"
  | "findMessage"
  | "showLatestMessages"
  | "loadNewerMessages"
  | "markRead"
  | "stopRun"
  | "answerAsk"
  | "computerRequestPreviews"
  | "retryRun"
  | "missingPictures"
  | "keptPictures"
  | "importSetupRead"
  | "keptFile"
  | "cardSignIn"
  | "cardSignedIn"
  | "peerChat"
> = {
  // After the first snapshot, only a lifecycle event or a gap needs another read. Other events
  // patch the cached snapshot in place.
  thread: async (
    [kind, id, utcOffset, botName, showToolActivity, revealedToolMessage, rosterSpace, roster],
    store,
  ) => {
    const thread = openThread(kind, id);
    await fresh(store, kind, id, thread);
    const memberLooks =
      rosterSpace === thread.snapshot?.spaceId
        ? new Map(roster.map((bot) => [bot.id, bot]))
        : undefined;
    return threadView(
      thread,
      utcOffset,
      viewer(),
      botName,
      showToolActivity,
      revealedToolMessage,
      memberLooks,
    );
  },

  sideChats: async ([botId, parent], store, storage) => {
    if (!botId || !parent || openThread("bot", botId).snapshot?.threadId !== parent) return [];
    const [links, drafts] = await Promise.all([
      rpc(store, "threads/sideChats", { botId }),
      draftSideChats(storage, botId, parent),
    ]);
    const saved = new Set(links.map((link) => link.id));
    return [...links, ...drafts.filter((draft) => !saved.has(draft.id))];
  },

  startSideChat: async ([botId, parent, messageId, clientNonce], store) => {
    let id = "";
    const { error } = await reply(async () => {
      id = await startSideChat(store, botId, parent, messageId, clientNonce);
    });
    return { id, error };
  },

  replyTarget: ([kind, id, messageId, botName]) => ({
    label: messageId ? replyTargetLabel(openThread(kind, id), messageId, botName, viewer()) : "",
  }),

  // The first ask reads the snapshot, which gives the stream its cursor; the view then asks
  // again to open the stream, which replays what followed and stays open.
  threadLive: async ([kind, id, _attempt], store) => {
    const thread = openThread(kind, id);
    if (!thread.snapshot) {
      await fresh(store, kind, id, thread);
      thread.endStatus = READY_TO_OPEN;
      return live(thread);
    }
    // A reconnect may have missed events the server no longer replays, so the snapshot is read again.
    if (thread.opened) {
      thread.stale = true;
      try {
        await fresh(store, kind, id, thread);
      } catch (error) {
        rethrowBake(error);
        thread.endStatus = error instanceof ApiError ? error.status : 0;
        return live(thread);
      }
    }
    thread.opened = true;
    thread.connected = true;
    thread.endStatus = 0;
    return rpcStream(
      store,
      "threads/subscribe",
      // One event before the cursor is replayed and ignored, so the stream answers as it opens
      // rather than at the next event.
      { ...threadTarget(kind, id), cursor: Math.max(-1, thread.snapshot.cursor - 1) },
      {
        onEvent: (event) => {
          const threadEvent = event as ThreadSnapshotEvent;
          rememberTerminalRun(thread.terminalRuns, threadEvent);
          const before = thread.snapshot;
          thread.snapshot = reduceThreadSnapshot(before, threadEvent);
          if (threadEvent.type === "thread.cleared" && thread.snapshot !== before)
            invalidateThreadHistory(thread);
          if (needsThreadSnapshotAfterEvent(threadEvent)) thread.stale = true;
          thread.seq += 1;
        },
        onEnd: (end: LiveEnd) => {
          thread.connected = false;
          thread.endStatus = end.status;
          thread.seq += 1;
        },
        value: () => live(thread),
      },
    );
  },

  missingPictures: async ([kind, id], store) => {
    const thread = openThread(kind, id);
    await fresh(store, kind, id, thread);
    return missingPictures(thread);
  },

  importSetupRead: async ([kind, id, rowIds], store) =>
    Promise.all(rowIds.map((rowId) => readSetupMarks(store, kind, id, rowId))),

  keptPictures: ([kind, id, artifactIds], store, storage) =>
    keepPictures(store, storage, kind, id, artifactIds),

  keptFile: async ([kind, id, artifactId, name], store, storage) => {
    let path = "";
    const answer = await reply(async () => {
      path = await keepFile(store, storage, kind, id, artifactId, name);
    });
    return { ...answer, path };
  },

  quoteSelection: async ([kind, id, messageId, hint]) => {
    let quote: string | undefined;
    const answer = await reply(async () => {
      const message = openThread(kind, id).snapshot?.messages.find(
        (entry) => entry.id === messageId,
      );
      if (!message) throw new Refusal("That passage can’t be quoted.");
      const { deriveMessageQuote } = await import("@rakazo/core/message-quote");
      const blocks = message.blocks as MessageBlock[];
      const format = message.role === "user" ? "plain-text" : "markdown";
      const original = deriveMessageQuote(blocks, hint, format);
      const cleaned = !original && format === "markdown" ? withoutFlattenedListMarkers(hint) : hint;
      quote =
        original ?? (cleaned !== hint ? deriveMessageQuote(blocks, cleaned, format) : undefined);
      if (!quote) throw new Refusal("That passage can’t be quoted.");
    });
    return { ...answer, messageId, text: quote ?? "" };
  },

  composerIdentity: () => {
    composers += 1;
    return {
      id: `${Date.now().toString(36)}-${composers}-${Math.random().toString(36).slice(2)}`,
      maxQuotes: MAX_REPLY_QUOTES,
      maxQuoteComment: REPLY_QUOTE_COMMENT_MAX_LENGTH,
    };
  },

  // The files are saved first, each as an artifact of the chat, and the message names them.
  sendMessage: async (
    [
      kind,
      id,
      text,
      paths,
      names,
      types,
      clientNonce,
      replyTo,
      picked,
      pageId,
      pageTitle,
      quotes,
      parent,
      anchor,
      pointPath,
    ],
    store,
    storage,
  ) => {
    let started = "";
    const { error } = await reply(async () => {
      const scope = chatSendScope(store);
      const question = kind === "bot" ? sideChatQuestion(text) : null;
      if (question !== null) {
        if (pointPath || paths.length || replyTo || pageId || quotes.length)
          throw new Refusal("Open a side chat first to attach files or reply.");
        started = await startSideChat(store, id, parent, anchor, clientNonce);
        scope.requireSignedIn();
        if (question)
          await rpc(
            store,
            "threads/send",
            {
              botId: id,
              sideThreadId: started,
              expectedThreadId: started,
              text: question,
              clientNonce,
            },
            scope,
          );
        if (scope.signedIn())
          await sentDraft(storage, kind, id, { text, pageId, pageTitle, paths, quotes });
        return;
      }
      const thread = openThread(kind, id);
      // Named first: a send that fails here leaves no uploaded file behind.
      const mentions = await messageMentions(store, kind, id, text, picked);
      const artifactIds: string[] = [];
      for (const [at, path] of paths.entries()) {
        scope.requireSignedIn();
        const file = { path, name: names[at] ?? "File", type: types[at] ?? "" };
        artifactIds.push(
          await upload(store, storage, kind, id, file, `${clientNonce}-${at}`, scope),
        );
      }
      scope.requireSignedIn();
      const selection = pointPath
        ? await uploadSelection(store, kind, id, parent, pointPath, scope)
        : undefined;
      if (selection) artifactIds.push(selection.imageArtifactId);
      const page = pageId ? { id: pageId, title: pageTitle } : null;
      const composed = pageReply(text, thread.snapshot?.messages ?? [], page, replyTo);
      const receipt = await rpc(
        store,
        "threads/send",
        {
          ...threadTarget(kind, id),
          ...(sideThreadId(kind) ? { expectedThreadId: sideThreadId(kind) } : {}),
          ...composed,
          ...(selection ? { expectedThreadId: parent, pointSources: [selection] } : {}),
          ...(composed.replyToMessageId ? { fromPage: true } : {}),
          ...(mentions.length > 0 ? { mentions } : {}),
          ...(artifactIds.length > 0 ? { artifactIds } : {}),
          ...(replyTo ? { replyToMessageId: replyTo } : {}),
          ...(quotes.length
            ? {
                replyQuotes: quotes.map(({ messageId, text, comment }) => ({
                  messageId,
                  text: truncateReplyQuote(text.trim()),
                  ...(comment.trim() ? { comment: comment.trim() } : {}),
                })),
              }
            : {}),
          clientNonce,
        },
        scope,
      );
      if (!scope.signedIn()) return;
      leaveHistory(thread);
      if (receipt.runId && receipt.taskId) {
        thread.snapshot = applyThreadSendReceipt(
          thread.snapshot,
          { botId: id, runId: receipt.runId, taskId: receipt.taskId },
          thread.terminalRuns,
        );
      }
      // With the stream down the message would not arrive on its own.
      if (!thread.connected) thread.stale = true;
      thread.seq += 1;
      await sentDraft(storage, kind, id, { text, pageId, pageTitle, paths, quotes });
      await releaseComposerFiles(storage, pointPath ? [...paths, pointPath] : paths);
    });
    return { id: error ? "" : started, error };
  },

  loadOlder: ([kind, id], store) =>
    reply(async () => {
      const thread = openThread(kind, id);
      const before = thread.snapshot?.olderCursor;
      if (before == null) return;
      const epoch = thread.historyEpoch;
      const page = await rpc(store, "threads/messages", { ...threadTarget(kind, id), before });
      if (epoch !== thread.historyEpoch || before !== thread.snapshot?.olderCursor) return;
      thread.snapshot = prependThreadHistoryPage(thread.snapshot, page);
      thread.seq += 1;
    }),

  findMessage: async ([kind, id, messageId], store) => {
    let found = { rowId: "", revealedToolMessage: "" };
    const answer = await reply(async () => {
      const thread = openThread(kind, id);
      const epoch = ++thread.historyEpoch;
      await fresh(store, kind, id, thread);
      if (epoch !== thread.historyEpoch || !thread.snapshot) return;
      found = locateMessageRow(thread, messageId, viewer());
      if (found.rowId) return;
      const before = thread.snapshot.messages;
      const page = await rpc(store, "threads/messages", {
        ...threadTarget(kind, id),
        around: { messageId },
      });
      if (epoch !== thread.historyEpoch || !thread.snapshot) return;
      const latest = leaveThreadWindow(thread.snapshot, thread.newerCursor);
      const opened = openThreadWindow(
        latest,
        preserveLivePageChanges(page, before, thread.snapshot.messages),
      );
      found = locateMessageRow({ ...thread, ...opened }, messageId, viewer());
      if (!found.rowId) throw new Refusal("This message is no longer available.");
      thread.snapshot = opened.snapshot;
      thread.newerCursor = opened.newerCursor;
      thread.newerProbe = undefined;
      thread.seq += 1;
    });
    return { ...answer, ...found };
  },

  loadNewerMessages: ([kind, id], store) =>
    reply(async () => {
      const thread = openThread(kind, id);
      const cursor = thread.newerCursor;
      if (cursor === null || !thread.snapshot) return;
      const before = thread.snapshot.messages;
      const epoch = thread.historyEpoch;
      const probe = thread.newerProbe ?? cursor + 1;
      const page = await rpc(store, "threads/messages", {
        ...threadTarget(kind, id),
        around: { seq: probe },
      });
      if (epoch !== thread.historyEpoch || thread.newerCursor !== cursor || !thread.snapshot)
        return;
      const next = appendNewerThreadPage(
        thread.snapshot,
        cursor,
        preserveLivePageChanges(page, before, thread.snapshot.messages),
        page.coveredThroughSeq,
      );
      const progress = forwardProbeAfterPage({
        probe,
        newerCursor: cursor,
        nextCursor: next.newerCursor,
        reportedCoverage: page.coveredThroughSeq ?? null,
      });
      if (progress.stalled) throw new Refusal("Could not load newer messages.");
      thread.snapshot = next.snapshot;
      thread.newerCursor = next.newerCursor;
      thread.newerProbe = progress.probe;
      thread.seq += 1;
    }),

  showLatestMessages: ([kind, id]) => {
    leaveHistory(openThread(kind, id));
    return { error: "" };
  },

  // An emoji is a reply to the message, which every client shows as a count under it.
  reactToMessage: ([kind, id, messageId, reaction], store) =>
    reply(async () => {
      const thread = openThread(kind, id);
      if (!(MESSAGE_REACTIONS as readonly string[]).includes(reaction))
        throw new Refusal("That reaction is not available.");
      await rpc(store, "threads/react", {
        ...threadTarget(kind, id),
        messageId,
        reaction: reaction as MessageReaction,
        clientNonce: `${messageId}:${reaction}:${Date.now().toString(36)}`,
      });
      // The reaction arrives as an event; without the stream it has to be read.
      thread.stale = true;
      thread.seq += 1;
    }),

  skipThreadImage: ([kind, id, messageId, artifactId], store) =>
    reply(async () => {
      const thread = openThread(kind, id);
      const space = thread.snapshot?.spaceId;
      const cleared = thread.cleared;
      const threadId = thread.snapshot?.threadId;
      await rpc(
        store,
        "threads/skipImage",
        { ...threadTarget(kind, id), messageId, artifactId },
        { space },
      );
      if (thread.snapshot && thread.snapshot.threadId === threadId && thread.cleared === cleared) {
        thread.snapshot = recordThreadImageSkips(thread.snapshot, messageId, [artifactId]);
        thread.seq += 1;
      }
    }),

  markRead: ([kind, id], store) =>
    reply(async () => {
      await rpc(store, "threads/markRead", threadTarget(kind, id));
    }),

  stopRun: ([kind, id], store) =>
    reply(async () => {
      await rpc(store, "threads/stop", threadTarget(kind, id));
    }),

  // The row names its message and block; what kind of question it is decides where the answer goes.
  computerRequestPreviews: ([kind, id, rowIds], store) =>
    Promise.all(
      rowIds.map(async (rowId) => {
        const card = findRowCard(store, kind, id, rowId);
        if (!card || !isPendingTakeoverComputer(card.block) || card.thread.settled.has(rowId))
          return { rowId, image: "" };
        const botId = computerCardBot(card.message, kind, id);
        const { runId } = card.message;
        if (!botId || !runId) return { rowId, image: "" };
        const preview = await bestEffort(
          "load Exact computer request preview",
          rpc(
            store,
            "computer/preview",
            { botId, runId },
            { space: card.thread.snapshot?.spaceId },
          ),
        );
        return { rowId, image: preview?.image ?? "" };
      }),
    ),

  answerAsk: ([kind, id, rowId, optionId, values], store) =>
    reply(async () => {
      const card = rowCard(store, kind, id, rowId);
      const { thread, message, block } = card;
      if (await answerCard(card, optionId, values)) {
        // What the card settled arrives as an event; without the stream it has to be read.
        thread.stale = true;
        thread.seq += 1;
        return;
      }
      const messageId = message.id;
      if (block.kind === "choice") {
        await rpc(store, "onboarding/choose", { botId: id, optionId });
      } else if (block.kind === "tool_question") {
        await rpc(store, "threads/answerToolQuestion", {
          ...threadTarget(kind, id),
          messageId,
          ...toolQuestionAnswer(block, optionId, values),
        });
      } else if (block.kind === "ask" && isSecretAskBlock(block)) {
        try {
          await rpc(store, "threads/answer", {
            ...threadTarget(kind, id),
            runId: message.runId ?? "",
            messageId,
            ...secretAnswer(block, optionId, values),
          });
        } catch (error) {
          rethrowBake(error);
          throw secretRefusal(error);
        }
      } else {
        await rpc(store, "threads/answer", {
          ...threadTarget(kind, id),
          runId: message.runId ?? "",
          messageId,
          answer: optionId,
        });
      }
      // The answered card arrives as an event; without the stream it has to be read.
      thread.stale = true;
      thread.seq += 1;
    }),

  // An app or server card's sign-in, opened in the browser when it needs one.
  cardSignIn: async ([kind, id, rowId, native], store) => {
    let started = { url: "", connectionId: "" };
    const answer = await reply(async () => {
      const card = rowCard(store, kind, id, rowId);
      started = await beginCardSignIn(card, native);
      card.thread.seq += 1;
    });
    return { ...answer, ...started };
  },

  cardSignedIn: async ([kind, id, rowId, connectionId], store) => {
    let status = "stopped";
    const answer = await reply(async () => {
      const card = rowCard(store, kind, id, rowId);
      status = await checkCardSignIn(card, connectionId);
      if (status !== "pending") {
        card.thread.stale = true;
        card.thread.seq += 1;
      }
    });
    return { ...answer, status };
  },

  peerChat: ([kind, id, peerBotId], store) => peerChat(store, kind, id, peerBotId),

  retryRun: ([kind, id, runId], store) =>
    reply(async () => {
      const thread = openThread(kind, id);
      await rpc(store, "threads/retry", { ...threadTarget(kind, id), runId });
      thread.stale = true;
      thread.seq += 1;
    }),
};

/**
 * What the person just did shows from the tap until the server's copy arrives: a sent message in
 * its chat, and the option picked on a question.
 */
export const threadOverlay: Overlay = (source, args, answer, writes) => {
  if (source !== "thread") return undefined;
  const [kind, id] = args as unknown as [string, string, number, number];
  const shown = answer as Thread;
  const here = (write: (typeof writes)[number], name: string) => {
    const [writeKind, writeId] = write.args as unknown as [string, string];
    return write.source === name && !write.reply && writeKind === kind && writeId === id;
  };
  const picked = new Map(
    writes
      .filter((write) => here(write, "answerAsk"))
      .map((write) => {
        const [, , rowId, optionId] = write.args as unknown as [string, string, string, string];
        return [rowId, optionId] as const;
      }),
  );
  const sending = writes
    .filter((write) => here(write, "sendMessage"))
    .flatMap((write) => {
      const [, , text, , names] = write.args as unknown as [
        string,
        string,
        string,
        string[],
        string[],
      ];
      if (kind === "bot" && sideChatQuestion(text) !== null) return [];
      const at = shown.rows.at(-1)?.at ?? 0;
      return [
        ...(text ? [{ ...blankRow(`sending:${write.id}`, "mine", at), text }] : []),
        ...names.map((name, index) => ({
          ...blankRow(`sending:${write.id}:${index}`, "file", at),
          text: name,
          mine: true,
        })),
      ];
    });
  if (sending.length === 0 && picked.size === 0) return undefined;
  const rows = [
    ...shown.rows
      .filter((entry) => sending.length === 0 || entry.id !== "working")
      .map((entry) => {
        const optionId = picked.get(entry.id);
        if (optionId === undefined || entry.state !== "open") return entry;
        // A form's card says what was done with it until the server's copy says so.
        if (entry.kind === "form" || entry.fields.length > 0) {
          const declined = optionId === DISMISS || optionId === DECLINE;
          return {
            ...entry,
            state: declined ? "closed" : "approved",
            note: optionId === DISMISS ? "Dismissed" : declined ? "Declined" : "Sent",
            options: [],
            fields: [],
          };
        }
        return {
          ...entry,
          state: "chosen",
          options: entry.options.map((option) => ({ ...option, chosen: option.id === optionId })),
        };
      }),
    ...sending,
  ];
  const next: Thread = { ...shown, rows, lastId: rows.at(-1)?.id ?? "" };
  return next as never;
};
