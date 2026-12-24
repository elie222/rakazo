import { createChatQueues } from "@rakazo/core";
import { useEffect, useMemo, useReducer } from "react";

type Change = { unread: boolean };
type ChatEvent =
  | { type: "started"; change: Change }
  | { type: "confirmed"; change: Change; unread: boolean }
  | { type: "failed"; change: Change };
type Refresh = { type: "refreshStarted" | "refreshed" };

type ChatRead = {
  pending: Change[];
  confirmed?: { unread: boolean; beforeRefresh: boolean };
};

function transition(state: ChatRead, event: ChatEvent | Refresh): ChatRead {
  switch (event.type) {
    case "started":
      return { ...state, pending: [...state.pending, event.change] };
    case "confirmed": {
      // A newer confirmation supersedes every older write, even if one timed out.
      const index = state.pending.indexOf(event.change);
      if (index < 0) return state;
      return {
        ...state,
        pending: state.pending.slice(index + 1),
        confirmed: { unread: event.unread, beforeRefresh: false },
      };
    }
    case "failed":
      return { ...state, pending: state.pending.filter((item) => item !== event.change) };
    // Only a fetch started after confirmation can replace the local result.
    case "refreshStarted":
      return state.confirmed
        ? { ...state, confirmed: { ...state.confirmed, beforeRefresh: true } }
        : state;
    case "refreshed":
      return state.confirmed?.beforeRefresh ? { ...state, confirmed: undefined } : state;
  }
}

type Reads = Map<string, ChatRead>;
type Action = ({ key: string } & ChatEvent) | Refresh;

function reduceReads(current: Reads, action: Action): Reads {
  if (!("key" in action) && !current.size) return current;
  const next = new Map(current);
  for (const key of "key" in action ? [action.key] : current.keys()) {
    const state = transition(current.get(key) ?? { pending: [] }, action);
    if (state.pending.length || state.confirmed) next.set(key, state);
    else next.delete(key);
  }
  return next;
}

const listeners = new Set<(action: Action) => void>();
const inOrder = createChatQueues();

// Consecutive swipes share a batch only until a thread action takes the next place.
type SwipeBatch = { latest: number; saved?: boolean };
const swipes = new Map<string, SwipeBatch>();

export async function writeInboxSwipe(key: string, unread: boolean, send: () => Promise<boolean>) {
  const batch: SwipeBatch = swipes.get(key) ?? { latest: 0 };
  const position = ++batch.latest;
  swipes.set(key, batch);
  try {
    return await enqueueRead(
      key,
      unread,
      async () => {
        // Keep the first write and the final choice. An intervening tap may have undone it.
        if (position > 1 && (batch.latest !== position || batch.saved === unread)) return false;
        const saved = await send();
        if (saved) batch.saved = unread;
        return saved;
      },
      (saved) => (saved ? unread : undefined),
    );
  } finally {
    if (swipes.get(key) === batch && batch.latest === position) swipes.delete(key);
  }
}

/** The thread and inbox must write in the same order as the user's actions. */
export function writeInboxRead<T>(
  key: string,
  unread: boolean | undefined,
  send: () => Promise<T>,
  resultUnread: (answer: T) => boolean | undefined,
): Promise<T> {
  swipes.delete(key);
  if (unread === undefined) return inOrder(key, send);
  return enqueueRead(key, unread, send, resultUnread);
}

async function enqueueRead<T>(
  key: string,
  unread: boolean,
  send: () => Promise<T>,
  resultUnread: (answer: T) => boolean | undefined,
): Promise<T> {
  const change = { unread };
  const emit = (event: ChatEvent) => {
    for (const listener of listeners) listener({ key, ...event });
  };
  emit({ type: "started", change });
  let saved: boolean | undefined;
  try {
    const answer = await inOrder(key, send);
    saved = resultUnread(answer);
    return answer;
  } finally {
    emit(
      saved === undefined
        ? { type: "failed", change }
        : { type: "confirmed", change, unread: saved },
    );
  }
}

export function useInboxReads() {
  const [reads, dispatch] = useReducer(reduceReads, new Map<string, ChatRead>());
  useEffect(() => {
    listeners.add(dispatch);
    return () => {
      listeners.delete(dispatch);
    };
  }, []);
  const unreadOverrides = useMemo(() => {
    const result = new Map<string, boolean>();
    for (const [key, state] of reads) {
      const unread = state.pending.at(-1)?.unread ?? state.confirmed?.unread;
      if (unread !== undefined) result.set(key, unread);
    }
    return result;
  }, [reads]);
  return { unreadOverrides, dispatch };
}
