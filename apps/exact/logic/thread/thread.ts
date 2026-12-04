import type {
  AgentImportSetupState,
  MessageBlock,
  MessageReaction,
  RpcOutput,
  ThreadMessage,
} from "@rakazo/contracts";
import { importSetupStateInput } from "@rakazo/core/import-setup";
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
  reduceThreadSnapshot,
  rememberTerminalRun,
} from "@rakazo/core/live-thread";
import { isSecretAskBlock, MESSAGE_REACTIONS } from "@rakazo/core/thread-cards";
import { isRetiredImportSetup } from "@rakazo/core/tool-activity";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Overlay, Result, Sources, Store } from "../../app.contract.d.ts";
import type { LiveEnd } from "../api/client.ts";
import { ApiError, Refusal, reply, rethrowBake, rpc, rpcStream } from "../api/client.ts";
import { readProfile } from "../auth/session.ts";
import { DECLINE, DISMISS, secretAnswer, secretRefusal, toolQuestionAnswer } from "./ask-forms.ts";
import { keepFile, keepPictures, releaseComposerFiles, upload } from "./attachments.ts";
import { answerCard, beginCardSignIn, checkCardSignIn } from "./card-actions.ts";
import { sentDraft } from "./drafts.ts";
import { messageMentions } from "./mentions.ts";
import { peerChat } from "./peer-chat.ts";
import {
  blankRow,
  blockRowId,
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
  const cleared = thread.cleared;
  const [next] = await Promise.all([
    rpc(store, "threads/get", threadTarget(kind, id)),
    readViewer(store),
  ]);
  const setup = await readImportSetup(store, thread, next.messages);
  if (thread.cleared !== cleared) return;
  // Pages the reader already loaded stay; a snapshot older than what the events built is dropped.
  thread.snapshot = mergeThreadSnapshot(thread.snapshot, next, true);
  applyImportSetup(thread, setup);
  thread.stale = false;
  thread.seq += 1;
}

type SetupStates = [rowId: string, state: AgentImportSetupState][];

/** The transcript waits at most this long for a checklist's done marks, which then show unchecked. */
const SETUP_STATE_WAIT = 4_000;

/**
 * What each imported agent's checklist in `messages` has done, read before the snapshot or page
 * that holds them is applied. A check that fails keeps what was read before, as on web.
 */
async function readImportSetup(
  store: Store,
  thread: OpenThread,
  messages: readonly ThreadMessage[],
): Promise<SetupStates> {
  const checklists = messages.flatMap((message) =>
    (message.blocks as MessageBlock[]).flatMap((block, index) =>
      block.kind === "import_setup" && !isRetiredImportSetup(block)
        ? [
            {
              rowId: blockRowId(message.id, index),
              botId: message.botId ?? (thread.kind === "bot" ? thread.id : ""),
              block,
            },
          ]
        : [],
    ),
  );
  const states = await Promise.all(
    checklists.map(async ({ rowId, botId, block }): Promise<SetupStates> => {
      if (!botId) return [];
      const state = await bestEffort(
        "import setup state",
        rpc(store, "bots/importSetupState", importSetupStateInput(botId, block), {
          timeout: SETUP_STATE_WAIT,
        }),
      );
      return state ? [[rowId, state]] : [];
    }),
  );
  return states.flat();
}

function applyImportSetup(thread: OpenThread, states: SetupStates): void {
  for (const [rowId, state] of states) thread.importSetup.set(rowId, state);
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
function rowCard(store: Store, kind: string, id: string, rowId: string) {
  const thread = openThread(kind, id);
  const { messageId, index } = rowBlock(rowId);
  const message = thread.snapshot?.messages.find((entry) => entry.id === messageId);
  const block = message?.blocks[index];
  if (!message || !block) throw new Refusal("This question is no longer here.");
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

export const threadSources: Pick<
  Sources,
  | "thread"
  | "threadLive"
  | "composerIdentity"
  | "sendMessage"
  | "replyTarget"
  | "reactToMessage"
  | "loadOlder"
  | "findMessage"
  | "showLatestMessages"
  | "loadNewerMessages"
  | "markRead"
  | "stopRun"
  | "answerAsk"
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
  thread: async ([kind, id, utcOffset, botName, showToolActivity, revealedToolMessage], store) => {
    const thread = openThread(kind, id);
    await fresh(store, kind, id, thread);
    return threadView(thread, utcOffset, viewer(), botName, showToolActivity, revealedToolMessage);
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

  // Asked again when what a checklist item waits on may have changed (a model, an app, a routine).
  importSetupRead: async ([kind, id], store) => {
    const thread = openThread(kind, id);
    if (!thread.snapshot) return { count: thread.setupReads };
    const { cleared } = thread;
    const asked = ++thread.setupAsked;
    const setup = await readImportSetup(store, thread, thread.snapshot.messages);
    // A read asked later already landed, or is still on its way with newer marks.
    if (thread.cleared !== cleared || asked !== thread.setupAsked)
      return { count: thread.setupReads };
    applyImportSetup(thread, setup);
    thread.setupReads += 1;
    return { count: thread.setupReads };
  },

  keptPictures: ([kind, id, artifactIds], store, storage) =>
    keepPictures(store, storage, kind, id, artifactIds),

  keptFile: async ([kind, id, artifactId, name], store, storage) => {
    let path = "";
    const answer = await reply(async () => {
      path = await keepFile(store, storage, kind, id, artifactId, name);
    });
    return { ...answer, path };
  },

  composerIdentity: () => {
    composers += 1;
    return { id: `${Date.now().toString(36)}-${composers}-${Math.random().toString(36).slice(2)}` };
  },

  // The files are saved first, each as an artifact of the chat, and the message names them.
  sendMessage: (
    [kind, id, text, paths, names, types, clientNonce, replyTo, picked],
    store,
    storage,
  ) =>
    reply(async () => {
      const thread = openThread(kind, id);
      // Named first: a send that fails here leaves no uploaded file behind.
      const mentions = await messageMentions(store, kind, id, text, picked);
      const artifactIds: string[] = [];
      for (const [at, path] of paths.entries()) {
        const file = { path, name: names[at] ?? "File", type: types[at] ?? "" };
        artifactIds.push(await upload(store, storage, kind, id, file, `${clientNonce}-${at}`));
      }
      const receipt = await rpc(store, "threads/send", {
        ...threadTarget(kind, id),
        text,
        ...(mentions.length > 0 ? { mentions } : {}),
        ...(artifactIds.length > 0 ? { artifactIds } : {}),
        ...(replyTo ? { replyToMessageId: replyTo } : {}),
        clientNonce,
      });
      leaveHistory(thread);
      thread.snapshot = applyThreadSendReceipt(
        thread.snapshot,
        { botId: id, runId: receipt.runId, taskId: receipt.taskId },
        thread.terminalRuns,
      );
      // With the stream down the message would not arrive on its own.
      if (!thread.connected) thread.stale = true;
      thread.seq += 1;
      await sentDraft(storage, kind, id, text);
      await releaseComposerFiles(storage, paths);
    }),

  loadOlder: ([kind, id], store) =>
    reply(async () => {
      const thread = openThread(kind, id);
      const before = thread.snapshot?.olderCursor;
      if (before == null) return;
      const epoch = thread.historyEpoch;
      const page = await rpc(store, "threads/messages", { ...threadTarget(kind, id), before });
      const setup = await readImportSetup(store, thread, page.messages);
      if (epoch !== thread.historyEpoch || before !== thread.snapshot?.olderCursor) return;
      thread.snapshot = prependThreadHistoryPage(thread.snapshot, page);
      applyImportSetup(thread, setup);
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
      const setup = await readImportSetup(store, thread, page.messages);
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
      applyImportSetup(thread, setup);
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
      const setup = await readImportSetup(store, thread, page.messages);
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
      applyImportSetup(thread, setup);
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

  markRead: ([kind, id], store) =>
    reply(async () => {
      await rpc(store, "threads/markRead", threadTarget(kind, id));
    }),

  stopRun: ([kind, id], store) =>
    reply(async () => {
      await rpc(store, "threads/stop", threadTarget(kind, id));
    }),

  // The row names its message and block; what kind of question it is decides where the answer goes.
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
  cardSignIn: async ([kind, id, rowId], store) => {
    let started = { url: "", connectionId: "" };
    const answer = await reply(async () => {
      const card = rowCard(store, kind, id, rowId);
      started = await beginCardSignIn(card);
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
