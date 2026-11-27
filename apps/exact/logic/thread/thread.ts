import type { ThreadSnapshotEvent } from "@rakazo/core/live-thread";
import {
  applyThreadSendReceipt,
  mergeThreadSnapshot,
  needsThreadSnapshotAfterEvent,
  prependThreadHistoryPage,
  reduceThreadSnapshot,
  rememberTerminalRun,
} from "@rakazo/core/live-thread";
import type { Overlay, Result, Sources, Store } from "../../app.contract.d.ts";
import type { LiveEnd } from "../api/client.ts";
import { reply, rpc, rpcStream } from "../api/client.ts";
import { threadView } from "./thread-rows.ts";
import type { OpenThread } from "./thread-store.ts";
import { openThread, threadTarget } from "./thread-store.ts";

type Thread = Result<"thread">;

let sends = 0;

/** `Live.status` once the snapshot is read and the stream can open. */
const READY_TO_OPEN = -1;

async function readSnapshot(
  store: Store,
  kind: string,
  id: string,
  thread: OpenThread,
): Promise<void> {
  const next = await rpc(store, "threads/get", threadTarget(kind, id));
  // Pages the reader already loaded stay; a snapshot older than what the events built is dropped.
  thread.snapshot = mergeThreadSnapshot(thread.snapshot, next, true);
  thread.stale = false;
  thread.seq += 1;
}

const live = (thread: OpenThread) => ({
  seq: thread.seq,
  connected: thread.connected,
  status: thread.endStatus,
});

export const threadSources: Pick<
  Sources,
  "thread" | "threadLive" | "sendMessage" | "loadOlder" | "markRead" | "stopRun"
> = {
  // Asked again whenever the stream reports a change. It reads the server only after a lifecycle
  // event or a gap: every other answer is the snapshot the stream source read, as events patched it.
  thread: async ([kind, id, utcOffset], store) => {
    const thread = openThread(kind, id);
    if (thread.snapshot && thread.stale) await readSnapshot(store, kind, id, thread);
    return threadView(thread, utcOffset);
  },

  // The first ask reads the snapshot, which gives the stream its cursor; the view then asks
  // again to open the stream, which replays what followed and stays open.
  threadLive: async ([kind, id, _attempt], store) => {
    const thread = openThread(kind, id);
    if (!thread.snapshot) {
      await readSnapshot(store, kind, id, thread);
      thread.endStatus = READY_TO_OPEN;
      return live(thread);
    }
    // A reconnect may have missed events the server no longer replays, so the snapshot is read again.
    if (thread.opened) thread.stale = true;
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
          thread.snapshot = reduceThreadSnapshot(thread.snapshot, threadEvent);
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

  sendMessage: ([kind, id, text], store) =>
    reply(async () => {
      const thread = openThread(kind, id);
      sends += 1;
      const clientNonce = `${Date.now().toString(36)}-${sends}-${Math.random().toString(36).slice(2)}`;
      const receipt = await rpc(store, "threads/send", {
        ...threadTarget(kind, id),
        text,
        clientNonce,
      });
      thread.snapshot = applyThreadSendReceipt(
        thread.snapshot,
        { botId: id, runId: receipt.runId, taskId: receipt.taskId },
        thread.terminalRuns,
      );
      // With the stream down the message would not arrive on its own.
      if (!thread.connected) thread.stale = true;
      thread.seq += 1;
    }),

  loadOlder: ([kind, id], store) =>
    reply(async () => {
      const thread = openThread(kind, id);
      const before = thread.snapshot?.olderCursor;
      if (before == null) return;
      const page = await rpc(store, "threads/messages", { ...threadTarget(kind, id), before });
      thread.snapshot = prependThreadHistoryPage(thread.snapshot, page);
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
};

/** A sent message shows in its chat from the tap until the server's copy of it arrives. */
export const threadOverlay: Overlay = (source, args, answer, writes) => {
  if (source !== "thread") return undefined;
  const [kind, id] = args as unknown as [string, string, number];
  const shown = answer as Thread;
  const sending = writes.flatMap((write) => {
    if (write.source !== "sendMessage" || write.reply) return [];
    const [writeKind, writeId, text] = write.args as unknown as [string, string, string];
    if (writeKind !== kind || writeId !== id) return [];
    return [
      { id: `sending:${write.id}`, kind: "mine", text, author: "", at: shown.rows.at(-1)?.at ?? 0 },
    ];
  });
  if (sending.length === 0) return undefined;
  const rows = [...shown.rows.filter((entry) => entry.id !== "working"), ...sending];
  return { ...shown, rows, lastId: rows.at(-1)?.id ?? "" } as never;
};
