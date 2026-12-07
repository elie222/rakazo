import type { Group, ThreadSnapshot } from "@rakazo/contracts";
import type { LiveThreadMessage, LiveThreadSnapshot, ThreadView } from "@rakazo/core/live-thread";
import { allThreadViewMessages } from "@rakazo/core/live-thread";

export type ExactThreadSnapshot = ThreadSnapshot & LiveThreadSnapshot;
export type ExactThreadView = ThreadView<ExactThreadSnapshot>;

/** One open chat: its snapshot and optional jumped history window, and the state of its stream. */
export type OpenThread = {
  /** "bot" or "group", and which. */
  kind: string;
  id: string;
  view: ExactThreadView | null;
  snapshotRequest: number;
  snapshotResponse: number;
  groupChange?: { request: number; fields: Pick<ThreadSnapshot, "groupName" | "members"> };
  /** Counts applied changes, so the view re-reads when it moves. */
  seq: number;
  connected: boolean;
  /** The stream has opened at least once. */
  opened: boolean;
  /** The status that ended the stream, 0 for a dropped connection. */
  endStatus: number;
  /** A lifecycle event or a gap means the server's snapshot now says more than the events did. */
  stale: boolean;
  /** Counts clears, so a read that started before one is dropped. */
  cleared: number;
  historyEpoch: number;
  terminalRuns: Set<string>;
  /** What a card's own press settled that its block does not record (an undo, a connection). */
  settled: Map<string, string>;
};

const threads = new Map<string, OpenThread>();

export function threadLiveSnapshot(thread: OpenThread): ExactThreadSnapshot | null {
  return thread.view?.live ?? null;
}

export function threadAllMessages(thread: OpenThread): readonly LiveThreadMessage[] {
  return allThreadViewMessages(thread.view);
}

export function threadTarget(kind: string, id: string): { botId: string } | { groupId: string } {
  return kind === "group" ? { groupId: id } : { botId: id };
}

export function openThread(kind: string, id: string): OpenThread {
  const key = `${kind}:${id}`;
  let thread = threads.get(key);
  if (!thread) {
    thread = {
      kind,
      id,
      view: null,
      snapshotRequest: 0,
      snapshotResponse: 0,
      seq: 0,
      connected: false,
      opened: false,
      endStatus: 0,
      stale: false,
      cleared: 0,
      historyEpoch: 0,
      terminalRuns: new Set(),
      settled: new Map(),
    };
    threads.set(key, thread);
  }
  return thread;
}

export function updateOpenGroup(group: Group): void {
  const thread = threads.get(`group:${group.id}`);
  if (!thread) return;
  const fields = { groupName: group.name, members: group.members };
  thread.groupChange = { request: thread.snapshotRequest, fields };
  if (thread.view) {
    thread.view = { ...thread.view, live: { ...thread.view.live, ...fields } };
  }
}

/** Who is signed in, which decides whose questions and retries these are. "" until it is read. */
let viewerId = "";

export function viewer(): string {
  return viewerId;
}

export function rememberViewer(id: string): void {
  viewerId = id;
}

export function invalidateThreadHistory(thread: OpenThread): void {
  thread.cleared += 1;
  thread.historyEpoch += 1;
  if (thread.view && (thread.view.jumpedWindow !== null || thread.view.expandedHistory)) {
    thread.view = { ...thread.view, expandedHistory: false, jumpedWindow: null };
  }
}

/** Drops what a chat holds here, so its transcript is read again from the server. */
export function forgetThread(kind: string, id: string): void {
  const thread = threads.get(`${kind}:${id}`);
  if (!thread) return;
  thread.view = null;
  invalidateThreadHistory(thread);
  thread.seq += 1;
}

export function forgetThreads(): void {
  threads.clear();
  viewerId = "";
}
