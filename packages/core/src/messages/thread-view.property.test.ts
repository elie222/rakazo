import type { MessageBlock } from "@rakazo/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  LiveThreadMessage,
  LiveThreadSnapshot,
  ThreadSnapshotEvent,
} from "../threads/thread-snapshot-events.js";
import {
  applyEventToThreadView,
  applySendReceiptToThreadView,
  reconcileRefreshedThreadView,
} from "../threads/thread-snapshot-events.js";
import type { MessageIdentity, ThreadHistory, ThreadView } from "./message-pages.js";
import {
  allThreadViewMessages,
  appendJumpedNewerPage,
  applyCachedSnapshot,
  cacheableThreadSnapshot,
  createThreadView,
  leaveJumpedWindow,
  newestDurableSeq,
  oldestDurableSeq,
  openJumpedWindow,
  prependJumpedOlderPage,
  reconcileThreadViewRefresh,
  recordThreadViewImageSkips,
  visibleThreadMessages,
  visibleThreadOlderCursor,
} from "./message-pages.js";

type ModelMessage = LiveThreadMessage & { seq?: number };
type ModelSnapshot = LiveThreadSnapshot & {
  cursor: number;
  messages: ModelMessage[];
  computer?: { busyBotName?: string | null };
};
type ModelView = ThreadView<ModelSnapshot, ModelMessage>;

interface ServerRow {
  id: string;
  threadId: string;
  seq: number;
  role: "user" | "bot";
  runId?: string;
  blocks: MessageBlock[];
  visible: boolean;
}

interface ServerThread {
  threadId: string;
  botId: string;
  rows: ServerRow[];
  nextSeq: number;
  eventCursor: number;
  clearEpoch: number;
  historical: ModelSnapshot[];
  cached: ModelSnapshot[];
}

const TS = "2026-01-01T00:00:00.000Z";
const isDurable = (m: { id: string }) =>
  !m.id.startsWith("progress:") && !m.id.startsWith("subagent:");
const durableOf = <T extends MessageIdentity>(xs: readonly T[]) =>
  xs.filter((m) => isDurable(m) && typeof m.seq === "number");

function toMsg(row: ServerRow): ModelMessage {
  return {
    id: row.id,
    threadId: row.threadId,
    seq: row.seq,
    role: row.role,
    ...(row.runId ? { runId: row.runId } : {}),
    blocks: structuredClone(row.blocks),
    botId: row.role === "bot" ? "bot-1" : undefined,
    createdAt: TS,
  };
}

function expectedBlocks(
  id: string,
  blocks: readonly MessageBlock[],
  skips?: Record<string, readonly string[]>,
) {
  const skipped = skips?.[id];
  if (!skipped?.length) return structuredClone([...blocks]);
  const ids = new Set(skipped);
  return blocks.map((b) =>
    b.kind === "image" && ids.has(b.artifactId) ? { ...b, skipModel: true } : b,
  );
}

class ServerOracle {
  readonly threads = new Map<string, ServerThread>();
  private nextRun = 1;

  constructor(
    specs: ReadonlyArray<{ threadId: string; botId: string; hiddenMask: readonly boolean[] }>,
    readonly pageSize: number,
  ) {
    for (const spec of specs) {
      const rows: ServerRow[] = spec.hiddenMask.map((hidden, i) => {
        const role: "user" | "bot" = i % 2 === 0 ? "user" : "bot";
        const blocks: MessageBlock[] = [{ kind: "text", text: `${role}:${i}:v0` }];
        if (role === "user" && i % 6 === 0)
          blocks.push({
            kind: "image",
            artifactId: `img-${spec.threadId}-${i}`,
            mimeType: "image/png",
            name: "i.png",
          });
        if (role === "bot" && i % 5 === 1)
          blocks.push({
            kind: "cloud_agent",
            agentId: `ca-${spec.threadId}-${i}`,
            title: "Cloud",
            status: "running",
            url: "",
          });
        if (role === "bot" && i % 9 === 3)
          blocks.push({
            kind: "subagent",
            agentId: `sa-${spec.threadId}-${i}`,
            name: "Helper",
            task: "Work",
            status: "running",
          });
        return {
          id: `${spec.threadId}-m${i}`,
          threadId: spec.threadId,
          seq: i,
          role,
          ...(role === "bot" && i % 9 === 3 ? { runId: `rh-${spec.threadId}-${i}` } : {}),
          blocks,
          visible: !hidden,
        };
      });
      const state: ServerThread = {
        threadId: spec.threadId,
        botId: spec.botId,
        rows,
        nextSeq: rows.length,
        eventCursor: Math.max(1, rows.length),
        clearEpoch: 0,
        historical: [],
        cached: [],
      };
      this.threads.set(spec.threadId, state);
      const snap = this.latestSnapshot(spec.threadId);
      state.historical.push(snap);
      state.cached.push(snap);
    }
  }

  thread = (tid: string) => this.threads.get(tid)!;
  visibleInRange = (tid: string, min: number, max: number) =>
    this.thread(tid).rows.filter((r) => r.visible && r.seq >= min && r.seq <= max);

  latestSnapshot(tid: string): ModelSnapshot {
    const s = this.thread(tid);
    const start = Math.max(0, s.rows.length - this.pageSize);
    const slice = s.rows.slice(start);
    return {
      threadId: s.threadId,
      botId: s.botId,
      cursor: s.eventCursor,
      messages: slice.filter((r) => r.visible).map(toMsg),
      olderCursor: start > 0 ? (slice[0]?.seq ?? null) : null,
      run: null,
      activeRuns: [],
    };
  }

  aroundPage(tid: string, targetSeq: number, omitCoverage = false) {
    const s = this.thread(tid);
    const half = Math.floor(this.pageSize / 2);
    const maxSeq = targetSeq + half;
    const rows = s.rows
      .filter((r) => r.seq >= Math.max(0, targetSeq - half) && r.seq <= maxSeq)
      .slice(0, this.pageSize);
    const coveredThroughSeq =
      rows.length >= this.pageSize ? (rows[rows.length - 1]?.seq ?? maxSeq) : maxSeq;
    const hasOlder = rows[0] ? s.rows.some((r) => r.seq < rows[0]!.seq) : false;
    return {
      threadId: s.threadId,
      messages: rows.filter((r) => r.visible).map(toMsg),
      olderCursor: hasOlder ? (rows[0]?.seq ?? null) : null,
      ...(omitCoverage ? {} : { coveredThroughSeq }),
    };
  }

  olderPage(tid: string, beforeSeq: number): ThreadHistory<ModelMessage> {
    const older = this.thread(tid).rows.filter((r) => r.seq < beforeSeq);
    const start = Math.max(0, older.length - this.pageSize);
    const slice = older.slice(start);
    return {
      threadId: tid,
      messages: slice.filter((r) => r.visible).map(toMsg),
      olderCursor: start > 0 ? (slice[0]?.seq ?? null) : null,
    };
  }

  createMessage(tid: string, visible: boolean, role: "user" | "bot"): ThreadSnapshotEvent | null {
    const s = this.thread(tid);
    const seq = s.nextSeq++;
    const row: ServerRow = {
      id: `${tid}-m${seq}`,
      threadId: tid,
      seq,
      role,
      blocks: [{ kind: "text", text: `${role}:${seq}:v0` }],
      visible,
    };
    s.rows.push(row);
    s.eventCursor += 1;
    if (s.historical.length < 6) {
      const snap = this.latestSnapshot(tid);
      s.historical.push(snap);
      if (s.cached.length < 6) s.cached.push(snap);
    }
    if (!visible) return null;
    return {
      id: `e-${s.eventCursor}`,
      type: "thread.message.created",
      threadId: tid,
      seq: s.eventCursor,
      botId: s.botId,
      createdAt: TS,
      payload: {
        messageId: row.id,
        seq: row.seq,
        role: row.role,
        blocks: structuredClone(row.blocks),
      },
    };
  }

  updateMessage(
    tid: string,
    pick: number,
    opts: { targetId?: string; staleSeq?: number; omitSeq?: boolean; runId?: string } = {},
  ) {
    const s = this.thread(tid);
    const vis = s.rows.filter((r) => r.visible);
    if (!vis.length) return null;
    const row =
      (opts.targetId && vis.find((r) => r.id === opts.targetId)) || vis[pick % vis.length]!;
    const blocks: MessageBlock[] = row.blocks.map((b) =>
      b.kind === "text"
        ? { kind: "text", text: `${row.role}:${row.seq}:e${s.eventCursor + 1}` }
        : b.kind === "image" && row.role === "user"
          ? { ...b, skipModel: true }
          : b,
    );
    if (opts.staleSeq === undefined) {
      row.blocks = blocks;
      s.eventCursor += 1;
    }
    const seq = opts.staleSeq ?? s.eventCursor;
    const runId = opts.runId ?? row.runId;
    return {
      row,
      event: {
        id: `e-${seq}`,
        type: "thread.message.updated",
        threadId: tid,
        seq,
        botId: s.botId,
        ...(runId ? { runId } : {}),
        createdAt: TS,
        payload: {
          messageId: row.id,
          ...(opts.omitSeq ? {} : { seq: row.seq }),
          role: row.role,
          blocks: structuredClone(blocks),
        },
      } satisfies ThreadSnapshotEvent,
    };
  }

  cloudOrStopEvent(
    tid: string,
    kind: "cloud" | "run.completed" | "run.failed" | "run.cancelled",
    hint?: string,
  ): { runId?: string; event: ThreadSnapshotEvent } | null {
    const s = this.thread(tid);
    if (kind === "cloud") {
      const row = s.rows.find((r) =>
        r.blocks.some((b) => b.kind === "cloud_agent" && (!hint || b.agentId === hint)),
      );
      const b = row?.blocks.find(
        (x): x is Extract<MessageBlock, { kind: "cloud_agent" }> =>
          x.kind === "cloud_agent" && (!hint || x.agentId === hint),
      );
      if (!row || !b) return null;
      const status = b.status === "running" ? "finished" : "running";
      row.blocks = row.blocks.map((x) =>
        x.kind === "cloud_agent" && x.agentId === b.agentId ? { ...x, status } : x,
      );
      s.eventCursor += 1;
      return {
        event: {
          id: `e-${s.eventCursor}`,
          type: "thread.cloud_agent",
          threadId: tid,
          seq: s.eventCursor,
          botId: s.botId,
          createdAt: TS,
          payload: { agentId: b.agentId, title: b.title, status, url: "" },
        },
      };
    }
    const runId = hint ?? s.rows.find((r) => r.runId)?.runId ?? `run-${this.nextRun}`;
    s.eventCursor += 1;
    for (const r of s.rows) {
      if (r.runId === runId)
        r.blocks = r.blocks.map((b) =>
          b.kind === "subagent" && b.status === "running"
            ? { ...b, status: "failed", result: "stopped" }
            : b,
        );
    }
    return {
      runId,
      event: {
        id: `e-${s.eventCursor}`,
        type: kind,
        threadId: tid,
        seq: s.eventCursor,
        botId: s.botId,
        runId,
        createdAt: TS,
        payload: {},
      },
    };
  }

  progressOrClear(tid: string, kind: "progress" | "subagent" | "clear"): ThreadSnapshotEvent {
    const s = this.thread(tid);
    s.eventCursor += 1;
    if (kind === "clear") {
      s.rows = [];
      s.clearEpoch += 1;
      s.historical = [this.latestSnapshot(tid)];
      return {
        id: `e-${s.eventCursor}`,
        type: "thread.cleared",
        threadId: tid,
        seq: s.eventCursor,
        botId: s.botId,
        createdAt: TS,
        payload: {},
      };
    }
    const runId = `run-${this.nextRun}`;
    return {
      id: `e-${s.eventCursor}`,
      type: kind === "subagent" ? "thread.subagent" : "thread.progress",
      threadId: tid,
      seq: s.eventCursor,
      botId: s.botId,
      runId,
      createdAt: TS,
      payload:
        kind === "subagent"
          ? { agentId: `a-${this.nextRun}`, name: "H", task: "T", status: "running" }
          : { text: `S ${s.eventCursor}` },
    };
  }

  nextReceipt = (tid: string) => {
    const id = `run-${this.nextRun++}`;
    return { botId: this.thread(tid).botId, runId: id, taskId: id };
  };
}

interface SimState {
  oracle: ServerOracle;
  threadId: string;
  view: ModelView;
  computer: { busyBotName?: string | null } | null;
  everLive: boolean;
  synced: boolean;
  clearEpoch: number;
}

function assertInvariants(state: SimState) {
  const { view, oracle, threadId } = state;
  const server = oracle.thread(threadId);
  const byId = new Map(server.rows.map((r) => [r.id, r]));
  expect(view.live.threadId).toBe(threadId);
  if (state.everLive) expect(view.source).toBe("live"); // I9
  if (view.source === "live") state.everLive = true;

  // I1: live contiguous & ascending without internal gaps
  const liveDurable = durableOf(view.live.messages);
  const liveIds = liveDurable.map((m) => m.id);
  expect(liveIds).toEqual([...new Set(liveIds)]);
  for (let i = 1; i < liveDurable.length; i++)
    expect(liveDurable[i]!.seq!).toBeGreaterThan(liveDurable[i - 1]!.seq!);
  const atHead = state.synced && view.live.cursor === server.eventCursor;
  if (view.source === "live") {
    if (liveDurable.length > 0) {
      const lower = view.live.olderCursor ?? Number.NEGATIVE_INFINITY;
      expect(lower).toBeLessThanOrEqual(liveDurable[0]!.seq!);
      expect(liveIds).toEqual(
        oracle.visibleInRange(threadId, lower, liveDurable.at(-1)!.seq!).map((r) => r.id),
      );
      if (atHead) {
        const newestVis = server.rows.findLast((r) => r.visible)?.seq;
        if (newestVis !== undefined) expect(liveDurable.at(-1)!.seq).toBe(newestVis);
        for (const m of liveDurable)
          expect(m.blocks).toEqual(
            expectedBlocks(m.id, byId.get(m.id)!.blocks, view.live.skippedImageIds),
          );
      }
    } else if (view.live.olderCursor !== null) {
      expect(server.rows.some((r) => r.seq < view.live.olderCursor!)).toBe(true);
      if (atHead)
        expect(server.rows.filter((r) => r.seq >= view.live.olderCursor! && r.visible)).toEqual([]);
    } else if (atHead) expect(server.rows.filter((r) => r.visible)).toEqual([]);
  }

  // I2 + I8: jumpedWindow contiguity, strict separation from live, and probe monotonicity
  const w = view.jumpedWindow;
  if (w) {
    expect(w.threadId).toBe(view.live.threadId);
    expect(w.messages.every((m) => isDurable(m) && typeof m.seq === "number")).toBe(true);
    const winIds = w.messages.map((m) => m.id);
    expect(winIds).toEqual([...new Set(winIds)]);
    for (let i = 1; i < w.messages.length; i++)
      expect(w.messages[i]!.seq!).toBeGreaterThan(w.messages[i - 1]!.seq!);
    const winNewest = newestDurableSeq(w.messages);
    if (winNewest !== null) expect(winNewest).toBeLessThanOrEqual(w.newerCursor);
    expect(w.newerCursor).toBeLessThanOrEqual(w.coveredThroughSeq);
    expect(w.probeSeq).toBeGreaterThanOrEqual(w.coveredThroughSeq + 1);
    if (view.source === "live" || state.clearEpoch === server.clearEpoch) {
      expect(winIds).toEqual(
        oracle
          .visibleInRange(threadId, w.olderCursor ?? Number.NEGATIVE_INFINITY, w.coveredThroughSeq)
          .map((r) => r.id),
      );
    }
    if (atHead && view.source === "live") {
      for (const m of w.messages)
        expect(m.blocks).toEqual(
          expectedBlocks(m.id, byId.get(m.id)!.blocks, view.live.skippedImageIds),
        );
    }
    const liveOldest = oldestDurableSeq(view.live.messages);
    const liveStart =
      liveOldest === null
        ? view.live.olderCursor
        : view.live.olderCursor === null
          ? liveOldest
          : Math.min(liveOldest, view.live.olderCursor);
    expect(liveStart).not.toBeNull();
    expect(w.coveredThroughSeq + 1).toBeLessThan(liveStart!);
  }

  // I3 + I4: rendered contiguity, cache purity, cross-window uniqueness
  const rendered = durableOf(visibleThreadMessages(view));
  expect(rendered.map((m) => m.id)).toEqual([...new Set(rendered.map((m) => m.id))]);
  if (rendered.length > 0 && (view.source === "live" || state.clearEpoch === server.clearEpoch)) {
    expect(rendered.map((m) => m.id)).toEqual(
      oracle.visibleInRange(threadId, rendered[0]!.seq!, rendered.at(-1)!.seq!).map((r) => r.id),
    );
  }
  expect(visibleThreadOlderCursor(view)).toBe(w ? w.olderCursor : view.live.olderCursor);
  const cacheable = cacheableThreadSnapshot(view);
  if (view.source === "cached") expect(cacheable).toBeNull();
  else {
    expect(cacheable).toBe(view.live);
    if (w) {
      const liveSet = new Set(cacheable!.messages.map((m) => m.id));
      expect(w.messages.every((m) => !liveSet.has(m.id))).toBe(true);
    }
  }
  const allIds = durableOf(allThreadViewMessages(view)).map((m) => m.id);
  expect(allIds).toEqual([...new Set(allIds)]);
}

type Action =
  | { kind: "loadCached"; pick: number }
  | { kind: "openAround"; frac: number; omitCov: boolean; mode: "row" | "pastEnd" | "foreign" }
  | { kind: "prependOlder" }
  | { kind: "appendNewer"; mode: "normal" | "omitCov" | "stalled" | "foreign" }
  | { kind: "sseCreate"; visible: boolean; role: "user" | "bot"; foreign: boolean }
  | { kind: "sseUpdate"; pick: number; mode: "any" | "inWindow" | "equalCursor"; omitSeq: boolean }
  | { kind: "sseCloudOrStop"; op: "cloud" | "run.completed" | "run.failed" | "run.cancelled" }
  | { kind: "skipImage"; pick: number }
  | { kind: "sseProgressOrClear"; op: "progress" | "subagent" | "clear" }
  | { kind: "serverBurst"; count: number }
  | {
      kind: "refresh";
      mode: "fresh" | "stale" | "equalCursor";
      preserve: boolean | "always";
      helper: boolean;
    }
  | { kind: "send" }
  | { kind: "leave" }
  | { kind: "switchThread"; target: "thread-a" | "thread-b"; cached: boolean };

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  { weight: 2, arbitrary: fc.nat(10).map((pick) => ({ kind: "loadCached" as const, pick })) },
  {
    weight: 5,
    arbitrary: fc
      .tuple(
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.boolean(),
        fc.constantFrom("row" as const, "row" as const, "pastEnd" as const, "foreign" as const),
      )
      .map(([frac, omitCov, mode]) => ({ kind: "openAround" as const, frac, omitCov, mode })),
  },
  { weight: 3, arbitrary: fc.constant({ kind: "prependOlder" as const }) },
  {
    weight: 5,
    arbitrary: fc
      .constantFrom("normal" as const, "omitCov" as const, "stalled" as const, "foreign" as const)
      .map((mode) => ({ kind: "appendNewer" as const, mode })),
  },
  {
    weight: 4,
    arbitrary: fc
      .tuple(fc.boolean(), fc.constantFrom("user" as const, "bot" as const), fc.boolean())
      .map(([visible, role, foreign]) => ({ kind: "sseCreate" as const, visible, role, foreign })),
  },
  {
    weight: 4,
    arbitrary: fc
      .tuple(
        fc.nat(50),
        fc.constantFrom("any" as const, "inWindow" as const, "equalCursor" as const),
        fc.boolean(),
      )
      .map(([pick, mode, omitSeq]) => ({ kind: "sseUpdate" as const, pick, mode, omitSeq })),
  },
  {
    weight: 3,
    arbitrary: fc
      .constantFrom(
        "cloud" as const,
        "run.completed" as const,
        "run.failed" as const,
        "run.cancelled" as const,
      )
      .map((op) => ({ kind: "sseCloudOrStop" as const, op })),
  },
  { weight: 2, arbitrary: fc.nat(20).map((pick) => ({ kind: "skipImage" as const, pick })) },
  {
    weight: 4,
    arbitrary: fc
      .constantFrom("progress" as const, "subagent" as const, "clear" as const)
      .map((op) => ({ kind: "sseProgressOrClear" as const, op })),
  },
  {
    weight: 2,
    arbitrary: fc
      .integer({ min: 5, max: 18 })
      .map((count) => ({ kind: "serverBurst" as const, count })),
  },
  {
    weight: 4,
    arbitrary: fc
      .tuple(
        fc.constantFrom("fresh" as const, "stale" as const, "equalCursor" as const),
        fc.constantFrom<boolean | "always">(false, true, "always"),
        fc.boolean(),
      )
      .map(([mode, preserve, helper]) => ({ kind: "refresh" as const, mode, preserve, helper })),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "send" as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: "leave" as const }) },
  {
    weight: 2,
    arbitrary: fc
      .tuple(fc.constantFrom("thread-a" as const, "thread-b" as const), fc.boolean())
      .map(([target, cached]) => ({ kind: "switchThread" as const, target, cached })),
  },
);

function step(state: SimState, action: Action) {
  const { oracle, threadId } = state;
  const server = oracle.thread(threadId);
  const before = state.view;

  switch (action.kind) {
    case "loadCached": {
      const cached = server.cached[action.pick % server.cached.length]!;
      state.view = applyCachedSnapshot(before, structuredClone(cached));
      if (before.source === "live") expect(state.view).toBe(before);
      else {
        state.synced = false;
        state.clearEpoch = -1;
      }
      return;
    }
    case "openAround": {
      if (action.mode === "foreign") {
        expect(
          openJumpedWindow(before, { threadId: "foreign", messages: [], olderCursor: null }, 5),
        ).toBe(before);
        return;
      }
      if (action.mode === "row" && !server.rows.length) return;
      const targetSeq =
        action.mode === "pastEnd"
          ? server.nextSeq + 50
          : server.rows[Math.floor(action.frac * (server.rows.length - 1))]!.seq;
      const page = oracle.aroundPage(threadId, targetSeq, action.omitCov);
      state.view = openJumpedWindow(before, page, page.coveredThroughSeq);
      if (state.view.jumpedWindow) {
        expect(state.view.live).toBe(before.live);
        state.clearEpoch = server.clearEpoch;
      }
      return;
    }
    case "prependOlder": {
      const cursor = visibleThreadOlderCursor(before);
      if (cursor === null) return;
      const page = oracle.olderPage(threadId, cursor);
      state.view = prependJumpedOlderPage(before, page);
      if (before.jumpedWindow) {
        expect(state.view.live).toBe(before.live);
        expect(state.view.jumpedWindow?.olderCursor).toBe(page.olderCursor);
      } else expect(state.view.expandedHistory).toBe(true);
      return;
    }
    case "appendNewer": {
      const prevW = before.jumpedWindow;
      if (!prevW || action.mode === "foreign" || action.mode === "stalled") {
        const page = {
          threadId: action.mode === "foreign" ? "foreign" : threadId,
          messages: [],
          olderCursor: prevW?.olderCursor ?? null,
        };
        const cov = prevW && action.mode === "stalled" ? prevW.coveredThroughSeq : 10;
        expect(appendJumpedNewerPage(before, page, cov)).toBe(before);
        return;
      }
      const page = oracle.aroundPage(threadId, prevW.probeSeq, action.mode === "omitCov");
      const prevStreaming = before.live.messages.filter((m) => !isDurable(m)).map((m) => m.id);
      state.view = appendJumpedNewerPage(before, page, page.coveredThroughSeq);
      const nextW = state.view.jumpedWindow;
      if (nextW) {
        expect(nextW.coveredThroughSeq).toBeGreaterThanOrEqual(prevW.coveredThroughSeq);
        expect(nextW.newerCursor).toBeGreaterThanOrEqual(prevW.newerCursor);
        expect(nextW.probeSeq).toBeGreaterThanOrEqual(prevW.probeSeq);
        expect(state.view.live).toBe(before.live);
      } else {
        expect(state.view.live.cursor).toBe(before.live.cursor);
        expect(state.view.live.messages.filter((m) => !isDurable(m)).map((m) => m.id)).toEqual(
          prevStreaming,
        );
      }
      return;
    }
    case "sseCreate": {
      if (action.foreign) {
        expect(
          applyEventToThreadView(before, {
            id: "ef",
            type: "thread.message.created",
            threadId: "foreign",
            seq: 999_999,
            payload: { messageId: "fm", seq: 1, role: "bot", blocks: [] },
          }),
        ).toBe(before);
        return;
      }
      const evt = oracle.createMessage(threadId, action.visible, action.role);
      if (!evt || before.source === "cached" || !state.synced) {
        if (evt) state.synced = false;
        return;
      }
      state.view = applyEventToThreadView(before, evt);
      if (before.jumpedWindow) expect(state.view.jumpedWindow).toBe(before.jumpedWindow);
      return;
    }
    case "sseUpdate": {
      if (before.source === "cached") return;
      const winMsg =
        action.mode === "inWindow" && before.jumpedWindow?.messages.length
          ? before.jumpedWindow.messages[action.pick % before.jumpedWindow.messages.length]
          : undefined;
      const progress = before.live.messages.find((m) => m.id.startsWith("progress:"));
      const staleSeq = action.mode === "equalCursor" ? before.live.cursor : undefined;
      const res = oracle.updateMessage(threadId, action.pick, {
        targetId: winMsg?.id,
        staleSeq,
        omitSeq: action.omitSeq,
        runId: progress?.runId,
      });
      if (!res) return;
      const inLive = before.live.messages.some((m) => m.id === res.row.id);
      state.view = applyEventToThreadView(before, res.event);
      if (staleSeq !== undefined) {
        expect(state.view).toBe(before);
        return;
      }
      if (!inLive && progress)
        expect(state.view.live.messages.some((m) => m.id === progress.id)).toBe(true);
      if (before.jumpedWindow) {
        expect(state.view.jumpedWindow?.messages.map((m) => m.id)).toEqual(
          before.jumpedWindow.messages.map((m) => m.id),
        );
        expect(state.view.live.messages.some((m) => m.id === res.row.id)).toBe(inLive);
      }
      return;
    }
    case "sseCloudOrStop": {
      if (before.source === "cached") return;
      const hint =
        action.op === "cloud"
          ? before.jumpedWindow?.messages
              .flatMap((m) => m.blocks)
              .find(
                (b): b is Extract<MessageBlock, { kind: "cloud_agent" }> =>
                  b.kind === "cloud_agent",
              )?.agentId
          : before.jumpedWindow?.messages.find(
              (m) =>
                m.runId && m.blocks.some((b) => b.kind === "subagent" && b.status === "running"),
            )?.runId;
      const res = oracle.cloudOrStopEvent(threadId, action.op, hint);
      if (!res) return;
      state.view = applyEventToThreadView(before, res.event);
      if (res.runId) {
        for (const msg of state.view.jumpedWindow?.messages ?? []) {
          if (msg.runId === res.runId)
            for (const b of msg.blocks)
              if (b.kind === "subagent") expect(b.status).not.toBe("running");
        }
      }
      return;
    }
    case "skipImage": {
      const hits = allThreadViewMessages(before).filter((m) =>
        m.blocks.some((b) => b.kind === "image" && !b.skipModel),
      );
      if (!hits.length) return;
      const target = hits[action.pick % hits.length]!;
      const img = target.blocks.find(
        (b): b is Extract<MessageBlock, { kind: "image" }> => b.kind === "image" && !b.skipModel,
      )!;
      state.view = recordThreadViewImageSkips(before, target.id, [img.artifactId]);
      return;
    }
    case "sseProgressOrClear": {
      if (action.op === "clear") {
        const evt = oracle.progressOrClear(threadId, "clear");
        if (before.source === "cached") {
          state.synced = false;
          return;
        }
        state.view = applyEventToThreadView(before, evt);
        expect(state.view.jumpedWindow).toBeNull();
        expect(state.view.expandedHistory).toBe(false);
        state.synced = true;
        state.clearEpoch = server.clearEpoch;
        return;
      }
      if (before.source === "cached") return;
      state.view = applyEventToThreadView(before, oracle.progressOrClear(threadId, action.op));
      if (before.jumpedWindow) expect(state.view.jumpedWindow).toBe(before.jumpedWindow);
      return;
    }
    case "serverBurst": {
      for (let i = 0; i < action.count; i++)
        oracle.createMessage(threadId, i % 4 !== 0, i % 2 === 0 ? "user" : "bot");
      state.synced = false;
      return;
    }
    case "refresh": {
      const snap =
        action.mode === "stale" && server.historical.length
          ? structuredClone(server.historical[0]!)
          : {
              ...oracle.latestSnapshot(threadId),
              ...(action.mode === "equalCursor" ? { cursor: before.live.cursor } : {}),
            };
      if (action.helper) {
        const res = reconcileRefreshedThreadView(before, snap, state.computer, action.preserve);
        state.view = res.view;
        state.computer = res.computer;
      } else {
        state.view = reconcileThreadViewRefresh(before, snap, action.preserve);
      }
      expect(state.view.source).toBe("live");
      if (before.source === "live" && snap.cursor < before.live.cursor)
        expect(state.view).toBe(before);
      else {
        state.clearEpoch = server.clearEpoch;
        if (action.mode === "fresh") state.synced = true;
      }
      return;
    }
    case "send": {
      const receipt = oracle.nextReceipt(threadId);
      // Receipt itself preserves any in-flight jumpedWindow & expandedHistory
      const receiptOnly = applySendReceiptToThreadView(before, receipt)!;
      expect(receiptOnly.jumpedWindow).toBe(before.jumpedWindow);
      expect(receiptOnly.expandedHistory).toBe(before.expandedHistory);
      // Full client send leaves at send start, then applies receipt to live
      const next = applySendReceiptToThreadView(leaveJumpedWindow(before), receipt)!;
      state.view = next;
      expect(next.jumpedWindow).toBeNull();
      if (!before.jumpedWindow) expect(next.expandedHistory).toBe(before.expandedHistory);
      return;
    }
    case "leave": {
      state.view = leaveJumpedWindow(before);
      expect(state.view.jumpedWindow).toBeNull();
      expect(state.view.live).toBe(before.live);
      return;
    }
    case "switchThread": {
      if (action.target === threadId) return;
      state.threadId = action.target;
      state.everLive = !action.cached;
      state.synced = !action.cached;
      const targetServer = oracle.thread(action.target);
      state.clearEpoch = action.cached ? -1 : targetServer.clearEpoch;
      state.view = action.cached
        ? applyCachedSnapshot(before, structuredClone(targetServer.cached[0]!))
        : createThreadView(oracle.latestSnapshot(action.target), "live");
      expect(state.view.source).toBe(action.cached ? "cached" : "live");
      expect(state.view.jumpedWindow).toBeNull();
      expect(state.view.expandedHistory).toBe(false);
    }
  }
}

const hiddenMaskArb = fc
  .tuple(
    fc.array(fc.boolean(), { minLength: 10, maxLength: 100 }),
    fc.array(fc.tuple(fc.nat(100), fc.integer({ min: 3, max: 18 })), { maxLength: 3 }),
  )
  .map(([base, gaps]) => {
    const mask = [...base];
    for (const [start, len] of gaps) {
      if (!mask.length) break;
      for (let i = 0, o = start % mask.length; i < len && o + i < mask.length; i++)
        mask[o + i] = true;
    }
    return mask;
  });

describe("ThreadView property verification", () => {
  it("preserves all state, cache, window, and event invariants across randomized concurrent traces", () => {
    fc.assert(
      fc.property(
        hiddenMaskArb,
        hiddenMaskArb,
        fc.integer({ min: 4, max: 12 }),
        fc.boolean(),
        fc.array(actionArb, { minLength: 10, maxLength: 60 }),
        (maskA, maskB, pageSize, startCached, actions) => {
          const oracle = new ServerOracle(
            [
              { threadId: "thread-a", botId: "bot-1", hiddenMask: maskA },
              { threadId: "thread-b", botId: "bot-2", hiddenMask: maskB },
            ],
            pageSize,
          );
          const state: SimState = {
            oracle,
            threadId: "thread-a",
            view: createThreadView(
              oracle.latestSnapshot("thread-a"),
              startCached ? "cached" : "live",
            ),
            computer: null,
            everLive: !startCached,
            synced: !startCached,
            clearEpoch: 0,
          };
          assertInvariants(state);
          for (const action of actions) {
            step(state, action);
            assertInvariants(state);
          }
        },
      ),
      { seed: 202608123, numRuns: 300 },
    );
  });

  it("terminates bridging across arbitrarily long all-hidden peer-run gaps", () => {
    fc.assert(
      fc.property(fc.integer({ min: 5, max: 12 }), fc.integer({ min: 15, max: 60 }), (ps, gap) => {
        const mask = [
          ...Array.from({ length: 20 }, () => false),
          ...Array.from({ length: gap }, () => true),
          ...Array.from({ length: 20 }, () => false),
        ];
        const oracle = new ServerOracle(
          [{ threadId: "thread-a", botId: "bot-1", hiddenMask: mask }],
          ps,
        );
        const startPage = oracle.aroundPage("thread-a", 0);
        let view = openJumpedWindow(
          createThreadView(oracle.latestSnapshot("thread-a"), "live"),
          startPage,
          startPage.coveredThroughSeq,
        );
        expect(view.jumpedWindow).not.toBeNull();
        for (let n = 0; view.jumpedWindow && n < Math.ceil(mask.length / 2) + 5; n++) {
          const prevProbe = view.jumpedWindow.probeSeq;
          const page = oracle.aroundPage("thread-a", prevProbe);
          view = appendJumpedNewerPage(view, page, page.coveredThroughSeq);
          if (view.jumpedWindow) expect(view.jumpedWindow.probeSeq).toBeGreaterThan(prevProbe);
        }
        expect(view.jumpedWindow).toBeNull();
        expect(view.expandedHistory).toBe(true);
        expect(durableOf(visibleThreadMessages(view)).map((m) => m.id)).toEqual(
          oracle.visibleInRange("thread-a", 0, mask.length).map((r) => r.id),
        );
      }),
      { seed: 202608125, numRuns: 100 },
    );
  });
});
