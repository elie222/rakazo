import type { GroupMember } from "@rakazo/contracts";
import type { ChatTaskLayout, TaskThread } from "@rakazo/core";
import { createContext, use, useCallback, useEffect, useState } from "react";
import { useEventListener } from "../../../../lib/use-event-listener";

/** A bot in a chat with several bots, for marking whose task is whose. */
export type TaskBot = {
  id: string;
  name: string;
  color: string;
  avatarSet?: GroupMember["avatarSet"];
  /** No longer in this chat: its tasks stay readable, and take no reply. */
  removed?: boolean;
};

const RESOLVED_KEY_PREFIX = "rakazo:resolved-tasks";

function resolvedStorageKey(
  userId: string | undefined,
  spaceId: string | null | undefined,
  chatKey: string,
): string {
  return `${RESOLVED_KEY_PREFIX}:${userId ?? "anon"}:${spaceId ?? "default"}:${chatKey}`;
}

function readResolved(key: string): Set<string> {
  try {
    const raw = localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(
      Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [],
    );
  } catch {
    return new Set();
  }
}

function writeResolved(key: string, ids: ReadonlySet<string>): void {
  try {
    localStorage.setItem(key, JSON.stringify([...ids]));
  } catch {
    // Restricted storage must not block marking a task done.
  }
}

/**
 * Tasks the signed-in reader marked done in this chat. Each toggle reads the latest storage
 * snapshot and changes only that one task, so open tabs never overwrite each other's decisions.
 */
export function useResolvedTasks(
  userId: string | undefined,
  spaceId: string | null | undefined,
  chatKey: string,
): [ReadonlySet<string>, (taskId: string) => void] {
  const key = resolvedStorageKey(userId, spaceId, chatKey);
  const [resolved, setResolved] = useState<ReadonlySet<string>>(() => readResolved(key));

  useEffect(() => {
    setResolved(readResolved(key));
  }, [key]);

  useEventListener(typeof window !== "undefined" ? window : null, "storage", (event) => {
    if (event.key === key) setResolved(readResolved(key));
  });

  const toggle = useCallback(
    (taskId: string) => {
      const latest = readResolved(key);
      if (latest.has(taskId)) latest.delete(taskId);
      else latest.add(taskId);
      writeResolved(key, latest);
      setResolved(latest);
    },
    [key],
  );

  return [resolved, toggle];
}

export type TaskThreadsValue = {
  open: (taskId: string) => void;
  selectedId: string | null;
  resolved: ReadonlySet<string>;
  tasks: ReadonlyMap<string, TaskThread>;
  layout: ChatTaskLayout;
};

export const TaskThreadsContext = createContext<TaskThreadsValue | null>(null);

export function useTaskThreads() {
  return use(TaskThreadsContext);
}

/** The task whose card the chat leaves out, when `messageId` is one of its cards. */
export function hiddenTaskFor(
  value: TaskThreadsValue | null | undefined,
  messageId: string,
): TaskThread | undefined {
  if (!value?.layout.hidden.has(messageId)) return undefined;
  for (const task of value.tasks.values()) {
    if (task.messageId === messageId || task.cardMessageIds.includes(messageId)) return task;
  }
  return undefined;
}
