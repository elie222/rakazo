// @vitest-environment ctrl-dom

import type { ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import { act, useSyncExternalStore } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useThreadState } from "./use-thread-state";

function makeSnapshot(messages: ThreadMessage[], threadId = "t1"): ThreadSnapshot {
  return {
    threadId,
    botId: "b1",
    cursor: messages.length,
    olderCursor: null,
    messages,
    run: null,
    runs: [],
    computer: null,
    members: [],
    pendingVideos: [],
  } as unknown as ThreadSnapshot;
}

function makeMessage(id: string, text: string, extra?: Partial<ThreadMessage>): ThreadMessage {
  return {
    id,
    threadId: "t1",
    seq: 1,
    role: "bot",
    createdAt: "2026-10-30T12:00:00.000Z",
    blocks: [{ kind: "text", text }],
    ...extra,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("decouples deferred progress updates from parent renders while notifying live subscribers", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.push(cb);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());

  let parentRenders = 0;
  let liveRenders = 0;
  let api!: ReturnType<typeof useThreadState>;
  const latestLive: { current: ThreadSnapshot | null } = { current: null };

  function LiveChild({
    subscribeLive,
    getLiveSnapshot,
  }: Pick<ReturnType<typeof useThreadState>, "subscribeLive" | "getLiveSnapshot">) {
    liveRenders += 1;
    latestLive.current = useSyncExternalStore(subscribeLive, getLiveSnapshot);
    return null;
  }

  function Host({ streamResponses }: { streamResponses: boolean }) {
    parentRenders += 1;
    api = useThreadState(streamResponses);
    return <LiveChild subscribeLive={api.subscribeLive} getLiveSnapshot={api.getLiveSnapshot} />;
  }

  act(() => root.render(<Host streamResponses />));

  const initial = makeSnapshot([makeMessage("m1", "Hi", { role: "user", seq: 1 })]);
  act(() => api.commitSnapshot(initial));
  const rendersAfterInitial = parentRenders;
  const liveRendersAfterInitial = liveRenders;

  const progress1 = makeSnapshot([
    makeMessage("m1", "Hi", { role: "user", seq: 1 }),
    makeMessage("progress:r1", "Hel", { seq: 2, runId: "r1" }),
  ]);
  const progress2 = makeSnapshot([
    makeMessage("m1", "Hi", { role: "user", seq: 1 }),
    makeMessage("progress:r1", "Hello world", { seq: 2, runId: "r1" }),
  ]);

  act(() => {
    api.commitSnapshot(progress1, true);
    api.commitSnapshot(progress2, true);
  });
  // Coalesced to a single rAF and parent did not re-render.
  expect(frames).toHaveLength(1);
  expect(parentRenders).toBe(rendersAfterInitial);

  act(() => frames[0]?.(16));
  expect(parentRenders).toBe(rendersAfterInitial);
  expect(liveRenders).toBe(liveRendersAfterInitial + 1);
  expect(latestLive.current?.messages.map((m) => m.id)).toEqual(["m1", "progress:r1"]);
  expect(latestLive.current?.messages[1]?.blocks).toEqual([{ kind: "text", text: "Hello world" }]);

  // Toggling streamResponses off hides live progress in getLiveSnapshot too.
  act(() => root.render(<Host streamResponses={false} />));
  expect(latestLive.current?.messages.map((m) => m.id)).toEqual(["m1"]);

  // Non-deferred commit updates both coarse snapshot and live snapshot.
  const final = makeSnapshot([
    makeMessage("m1", "Hi", { role: "user", seq: 1 }),
    makeMessage("m2", "Hello world", { seq: 2, runId: "r1" }),
  ]);
  act(() => api.commitSnapshot(final, false));
  expect(api.snapshot?.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
  expect(latestLive.current?.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
});

it("applies pinnedAroundRef windowing to getLiveSnapshot", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.push(cb);
    return frames.length;
  });

  let api!: ReturnType<typeof useThreadState>;
  const latestLive: { current: ThreadSnapshot | null } = { current: null };

  function LiveChild({
    subscribeLive,
    getLiveSnapshot,
  }: Pick<ReturnType<typeof useThreadState>, "subscribeLive" | "getLiveSnapshot">) {
    latestLive.current = useSyncExternalStore(subscribeLive, getLiveSnapshot);
    return null;
  }

  function Host() {
    api = useThreadState(true);
    return <LiveChild subscribeLive={api.subscribeLive} getLiveSnapshot={api.getLiveSnapshot} />;
  }

  act(() => root.render(<Host />));
  api.pinnedAroundRef.current = {
    threadId: "t1",
    messageId: "m1",
    newerCursor: 2,
  };
  const snap = makeSnapshot([
    makeMessage("m1", "one", { seq: 1 }),
    makeMessage("m2", "two", { seq: 2 }),
    makeMessage("m3", "three", { seq: 3 }),
  ]);
  act(() => api.commitSnapshot(snap, true));
  act(() => frames[0]?.(16));
  expect(latestLive.current?.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
});
