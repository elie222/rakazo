import type { Routine, TaughtSkill, ThreadSnapshot } from "@rakazo/contracts";
import { threadWindowMessages, withLiveStreamingProgress } from "@rakazo/core";
import { useEffect, useMemo, useRef, useState } from "react";

export type PinnedAround = {
  botId?: string;
  groupId?: string;
  messageId: string;
  threadId: string;
  newerCursor: number;
  probeSeq?: number;
  coveredThroughSeq?: number;
};

/** The open chat's snapshot, the bot data loaded with it, and where its loaded history stands. */
export function useThreadState(streamResponses: boolean) {
  const [snapshot, setSnapshot] = useState<ThreadSnapshot | null>(null);
  const snapshotRef = useRef<ThreadSnapshot | null>(null);
  const streamResponsesRef = useRef(streamResponses);
  streamResponsesRef.current = streamResponses;
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [routinesBotId, setRoutinesBotId] = useState<string | null>(null);
  const [taughtSkills, setTaughtSkills] = useState<TaughtSkill[]>([]);
  const [taughtSkillsBotId, setTaughtSkillsBotId] = useState<string | null>(null);
  const bootstrappedThread = useRef<ThreadSnapshot | null>(null);
  const expandedHistoryThread = useRef<string | null>(null);
  const historyEpoch = useRef(0);
  const messageScroll = useRef<HTMLDivElement>(null);
  const pinnedAroundRef = useRef<PinnedAround | null>(null);
  const progressFrameRef = useRef<number | null>(null);

  function commitSnapshot(next: ThreadSnapshot | null, defer = false) {
    snapshotRef.current = next;
    if (defer && typeof requestAnimationFrame === "function") {
      if (progressFrameRef.current === null) {
        progressFrameRef.current = requestAnimationFrame(() => {
          progressFrameRef.current = null;
          setSnapshot(withLiveStreamingProgress(snapshotRef.current, streamResponsesRef.current));
        });
      }
      return;
    }
    if (progressFrameRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(progressFrameRef.current);
      progressFrameRef.current = null;
    }
    setSnapshot(withLiveStreamingProgress(next, streamResponsesRef.current));
  }

  useEffect(
    () => () => {
      if (progressFrameRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(progressFrameRef.current);
        progressFrameRef.current = null;
      }
    },
    [],
  );

  useEffect(() => {
    setSnapshot(withLiveStreamingProgress(snapshotRef.current, streamResponses));
  }, [streamResponses]);

  function updateSnapshot(update: (prev: ThreadSnapshot | null) => ThreadSnapshot | null) {
    commitSnapshot(update(snapshotRef.current));
  }

  /** Drops expanded or pinned history, and any page still loading for it. */
  function resetHistory() {
    expandedHistoryThread.current = null;
    pinnedAroundRef.current = null;
    historyEpoch.current += 1;
  }

  /** Empties the open chat after its history was cleared. */
  function clearOpenThread() {
    resetHistory();
    updateSnapshot((current) =>
      current
        ? { ...current, messages: [], openRequests: [], olderCursor: null, run: null }
        : current,
    );
  }

  // Live events update the full snapshot in the ref. Every rendered view sees only
  // the contiguous page until the reader catches up or jumps to the latest message.
  const pin = pinnedAroundRef.current;
  const newerCursor = pin && pin.threadId === snapshot?.threadId ? pin.newerCursor : null;
  const visibleSnapshot = useMemo(() => {
    if (!snapshot || newerCursor === null) return snapshot;
    return { ...snapshot, messages: [...threadWindowMessages(snapshot.messages, newerCursor)] };
  }, [snapshot, newerCursor]);

  return {
    snapshot: visibleSnapshot,
    snapshotRef,
    commitSnapshot,
    updateSnapshot,
    routines,
    setRoutines,
    routinesBotId,
    setRoutinesBotId,
    taughtSkills,
    setTaughtSkills,
    taughtSkillsBotId,
    setTaughtSkillsBotId,
    bootstrappedThread,
    expandedHistoryThread,
    historyEpoch,
    messageScroll,
    pinnedAroundRef,
    resetHistory,
    clearOpenThread,
  };
}

export type ThreadState = ReturnType<typeof useThreadState>;
