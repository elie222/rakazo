import type { AgentImportSetupState, ThreadSnapshot } from "@rakazo/contracts";
import type { LiveThreadSnapshot } from "@rakazo/core/live-thread";

/** One open chat: its snapshot as live events have patched it, and the state of its stream. */
export type OpenThread = {
  /** "bot" or "group", and which. */
  kind: string;
  id: string;
  snapshot: (ThreadSnapshot & LiveThreadSnapshot) | null;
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
  newerCursor: number | null;
  newerProbe?: number;
  terminalRuns: Set<string>;
  /** What a card's own press settled that its block does not record (an undo, a connection). */
  settled: Map<string, string>;
  /** What an imported agent's checklist has done, by its row; read with the snapshot. */
  importSetup: Map<string, AgentImportSetupState>;
  /** Counts checklist re-reads, so the transcript reads again when one lands. */
  setupReads: number;
  setupAsked: number;
};

const threads = new Map<string, OpenThread>();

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
      snapshot: null,
      seq: 0,
      connected: false,
      opened: false,
      endStatus: 0,
      stale: false,
      cleared: 0,
      historyEpoch: 0,
      newerCursor: null,
      terminalRuns: new Set(),
      settled: new Map(),
      importSetup: new Map(),
      setupReads: 0,
      setupAsked: 0,
    };
    threads.set(key, thread);
  }
  return thread;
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
  thread.newerCursor = null;
  thread.newerProbe = undefined;
}

/** Drops what a chat holds here, so its transcript is read again from the server. */
export function forgetThread(kind: string, id: string): void {
  const thread = threads.get(`${kind}:${id}`);
  if (!thread) return;
  thread.snapshot = null;
  invalidateThreadHistory(thread);
  thread.seq += 1;
}

export function forgetThreads(): void {
  threads.clear();
  viewerId = "";
}
