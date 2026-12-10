import type { GroupMember } from "@rakazo/contracts";
import type { ChatTaskLayout, TaskThread } from "@rakazo/core";
import { createContext, use, useCallback, useEffect, useState } from "react";

/** A bot in a chat with several bots, for marking whose task is whose. */
export type TaskBot = {
  id: string;
  name: string;
  color: string;
  avatarSet?: GroupMember["avatarSet"];
  /** No longer in this chat: its tasks stay readable, and take no reply. */
  removed?: boolean;
};

const RESOLVED_KEY = "rakazo:resolved-tasks";

function resolvedStorageKey(userId?: string): string {
  return userId ? `${RESOLVED_KEY}:${userId}` : RESOLVED_KEY;
}

function storedResolved(key: string): Set<string> {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? "[]");
    return new Set(Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

/** Tasks the user marked done, remembered on this device per signed-in user. */
export function useResolvedTasks(userId?: string) {
  const key = resolvedStorageKey(userId);
  const [state, setState] = useState<{ key: string; ids: ReadonlySet<string> }>(() => ({
    key,
    ids: storedResolved(key),
  }));
  const resolved = state.key === key ? state.ids : storedResolved(key);
  const toggle = useCallback(
    (agentId: string) => {
      setState((current) => {
        const base = current.key === key ? current.ids : storedResolved(key);
        const done = !base.has(agentId);
        const apply = (ids: ReadonlySet<string>) => {
          const next = new Set(ids);
          if (done) next.add(agentId);
          else next.delete(agentId);
          return next;
        };
        try {
          // Another tab may have marked other tasks since this one loaded, so only this one changes.
          localStorage.setItem(key, JSON.stringify([...apply(storedResolved(key))].slice(-500)));
        } catch {
          // Private windows can refuse storage; the choice still holds for this visit.
        }
        return { key, ids: apply(base) };
      });
    },
    [key],
  );
  return [resolved, toggle] as const;
}

/**
 * Present while the chat shows helpers as task threads: a row in the chat that opens the helper's
 * thread in the side panel. Without it the helper card folds open in place, as before.
 */
export type TaskThreadsValue = {
  selectedId: string | null;
  open: (agentId: string) => void;
  resolved: ReadonlySet<string>;
  /** Every task by agent id, so a line shows the task's latest state whichever card it sits on. */
  tasks?: ReadonlyMap<string, TaskThread>;
  /** Which tasks share a line in the chat, and which stay out of it. */
  layout?: ChatTaskLayout;
};

export const TaskThreadsContext = createContext<TaskThreadsValue | null>(null);

export function useTaskThreads() {
  return use(TaskThreadsContext);
}

/** A jump to a card the chat leaves out, from a search hit or a message link, opens its task. */
export function useOpenTaskForJump(request: { messageId: string } | null, handled: () => void) {
  const threads = useTaskThreads();
  useEffect(() => {
    const task = request ? hiddenTaskFor(threads, request.messageId) : undefined;
    if (!task) return;
    threads?.open(task.agentId);
    handled();
  }, [request]);
}

/** The task whose card the chat leaves out, when `messageId` is one of its cards. */
export function hiddenTaskFor(
  value: TaskThreadsValue | null | undefined,
  messageId: string,
): TaskThread | undefined {
  if (!value?.layout?.hidden.has(messageId)) return undefined;
  return [...(value.tasks?.values() ?? [])].find(
    (task) => task.messageId === messageId || task.cardMessageIds.includes(messageId),
  );
}
