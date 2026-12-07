import type { Routine, TaughtSkill, ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import type { ThreadView } from "@rakazo/core";
import {
  createThreadView,
  leaveJumpedWindow,
  resetThreadViewHistory,
  withLiveStreamingProgress,
} from "@rakazo/core";
import { useCallback, useEffect, useRef, useState } from "react";

export type WebThreadView = ThreadView<ThreadSnapshot, ThreadMessage>;

function projectWebThreadView(
  view: WebThreadView | null,
  streamResponses: boolean,
): WebThreadView | null {
  if (!view) return null;
  const live = withLiveStreamingProgress(view.live, streamResponses) ?? view.live;
  return live === view.live ? view : { ...view, live };
}

/** The open chat's ThreadView, the bot data loaded with it, and where its loaded history stands. */
export function useThreadState(streamResponses: boolean) {
  const [view, setView] = useState<WebThreadView | null>(null);
  const viewRef = useRef<WebThreadView | null>(null);
  const streamResponsesRef = useRef(streamResponses);
  streamResponsesRef.current = streamResponses;
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [routinesBotId, setRoutinesBotId] = useState<string | null>(null);
  const [taughtSkills, setTaughtSkills] = useState<TaughtSkill[]>([]);
  const [taughtSkillsBotId, setTaughtSkillsBotId] = useState<string | null>(null);
  const bootstrappedThread = useRef<ThreadSnapshot | null>(null);
  const historyEpoch = useRef(0);
  const jumpGeneration = useRef(0);
  const messageScroll = useRef<HTMLDivElement>(null);

  const commitView = useCallback((next: WebThreadView | null) => {
    viewRef.current = next;
    setView(projectWebThreadView(next, streamResponsesRef.current));
  }, []);

  useEffect(() => {
    setView(projectWebThreadView(viewRef.current, streamResponses));
  }, [streamResponses]);

  const updateView = useCallback(
    (update: (prev: WebThreadView | null) => WebThreadView | null) => {
      commitView(update(viewRef.current));
    },
    [commitView],
  );

  const commitSnapshot = useCallback(
    (next: ThreadSnapshot | null) => {
      commitView(next ? createThreadView(next, "live") : null);
    },
    [commitView],
  );

  const leaveHistory = useCallback(() => {
    jumpGeneration.current += 1;
    updateView((current) => (current ? leaveJumpedWindow(current) : current));
  }, [updateView]);

  /** Drops expanded or jumped history, and any page still loading for it. */
  const resetHistory = useCallback(() => {
    historyEpoch.current += 1;
    jumpGeneration.current += 1;
    const current = viewRef.current;
    const next = current ? resetThreadViewHistory(current) : null;
    if (next !== current) commitView(next);
  }, [commitView]);

  /** Empties the open chat after its history was cleared. */
  const clearOpenThread = useCallback(() => {
    historyEpoch.current += 1;
    jumpGeneration.current += 1;
    const current = viewRef.current;
    commitView(
      current
        ? createThreadView({ ...current.live, messages: [], olderCursor: null, run: null }, "live")
        : null,
    );
  }, [commitView]);

  return {
    view,
    viewRef,
    snapshot: view?.live ?? null,
    commitView,
    updateView,
    commitSnapshot,
    leaveHistory,
    routines,
    setRoutines,
    routinesBotId,
    setRoutinesBotId,
    taughtSkills,
    setTaughtSkills,
    taughtSkillsBotId,
    setTaughtSkillsBotId,
    bootstrappedThread,
    historyEpoch,
    jumpGeneration,
    messageScroll,
    resetHistory,
    clearOpenThread,
  };
}

export type ThreadState = ReturnType<typeof useThreadState>;
