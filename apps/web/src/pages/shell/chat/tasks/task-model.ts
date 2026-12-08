import type { GroupMember, ThreadMessage } from "@rakazo/contracts";
import { helperCardState } from "@rakazo/core";
import { createContext, use, useCallback, useState } from "react";

export type HelperBlock = Extract<ThreadMessage["blocks"][number], { kind: "subagent" }>;

/** How a helper's run ended, or that it is still running. */
type TaskRunState = "working" | "done" | "failed" | "stopped";
/**
 * What the user sees: a working task that waits on the user's answer needs input, and a finished
 * one waits for review until they mark it done.
 */
export type TaskThreadState = "working" | "input" | "review" | "done" | "failed" | "stopped";

/** Something a task made that the reader can open: a picture, a file or a page. */
export type TaskOutput = Extract<
  ThreadMessage["blocks"][number],
  { kind: "image" } | { kind: "file" } | { kind: "page" }
>;

/** One background helper as a thread: its latest card, what started it and the replies under it. */
export type TaskThread = {
  agentId: string;
  block: HelperBlock;
  /** The saved message holding the card; absent while only the turn's live card exists. */
  messageId?: string;
  /** Every saved card message id for this helper, so reply links to later cards still find it. */
  cardMessageIds: string[];
  botId?: string;
  run: TaskRunState;
  /** The user's message the helper was started for; "Show in chat" goes to it. */
  root?: ThreadMessage;
  /** The user's replies to the helper's card, oldest first. */
  replies: ThreadMessage[];
  /** A question the running helper put to the user in the chat, still unanswered. */
  ask?: ThreadMessage;
  createdAt: string;
  /** When the card last changed: when it finished, or its latest progress. */
  cardAt: string;
  updatedAt: string;
};

export function taskThreadState(block: HelperBlock): TaskRunState {
  if (block.status === "running") return "working";
  const { stopped, failed } = helperCardState(block);
  return stopped ? "stopped" : failed ? "failed" : "done";
}

/** What a thread shows: a finished or failed helper waits on the reader until it is marked done. */
export function displayState(
  task: Pick<TaskThread, "agentId" | "run" | "ask">,
  resolved: ReadonlySet<string>,
): TaskThreadState {
  if (task.run === "working" && task.ask) return "input";
  if (task.run === "failed") return resolved.has(task.agentId) ? "done" : "failed";
  if (task.run !== "done") return task.run;
  return resolved.has(task.agentId) ? "done" : "review";
}

function hasPendingAsk(message: ThreadMessage) {
  return message.blocks.some(
    (block) =>
      block.kind === "ask" && block.status !== "answered" && !block.dismissed && !block.expired,
  );
}

export function isOutput(block: ThreadMessage["blocks"][number]): block is TaskOutput {
  return block.kind === "image" || block.kind === "file" || block.kind === "page";
}

/** A bot in a chat with several bots, for marking whose task is whose. */
export type TaskBot = {
  id: string;
  name: string;
  color: string;
  avatarSet?: GroupMember["avatarSet"];
  /** No longer in this chat: its tasks stay readable, and take no reply. */
  removed?: boolean;
};

/**
 * Every helper in a chat, newest first. A running helper's live card and the saved message that
 * replaces it have different ids, so the agent id is what ties them together. A user message that
 * replies to a helper's card is a reply in its thread.
 */
export function collectTaskThreads(
  messages: readonly ThreadMessage[],
  answerableAskIds?: ReadonlySet<string>,
): TaskThread[] {
  const byAgent = new Map<string, TaskThread>();
  // The user message that could have started a helper, and the runs each bot has posted from
  // since: a helper started from a bot's second run came from something else, like a routine.
  let lastUser: ThreadMessage | undefined;
  const runsSince = new Map<string, Set<string>>();
  for (const message of messages) {
    if (message.role === "user") {
      lastUser = message;
      runsSince.clear();
      continue;
    }
    const botKey = message.botId ?? "";
    const runs = runsSince.get(botKey) ?? new Set<string>();
    runsSince.set(botKey, runs);
    if (message.runId) runs.add(message.runId);
    for (const block of message.blocks) {
      if (block.kind !== "subagent") continue;
      const previous = byAgent.get(block.agentId);
      byAgent.delete(block.agentId);
      const savedId = message.id.startsWith("subagent:") ? undefined : message.id;
      const cardMessageIds = previous?.cardMessageIds ?? [];
      if (savedId && !cardMessageIds.includes(savedId)) cardMessageIds.push(savedId);
      byAgent.set(block.agentId, {
        agentId: block.agentId,
        block,
        messageId: savedId ? (previous?.messageId ?? savedId) : previous?.messageId,
        cardMessageIds,
        botId: message.botId ?? previous?.botId,
        run: taskThreadState(block),
        root: previous ? previous.root : runs.size < 2 ? lastUser : undefined,
        replies: [],
        createdAt: previous?.createdAt ?? message.createdAt,
        cardAt: message.createdAt,
        updatedAt: message.createdAt,
      });
    }
  }
  const byMessage = new Map<string, TaskThread>();
  for (const task of byAgent.values()) {
    for (const id of task.cardMessageIds) byMessage.set(id, task);
  }
  for (const message of messages) {
    const parent = message.replyToMessageId ? byMessage.get(message.replyToMessageId) : undefined;
    if (message.role !== "user" || !parent) continue;
    parent.replies.push(message);
    if (message.createdAt > parent.updatedAt) parent.updatedAt = message.createdAt;
  }
  // A helper asks from its own run, which posts nothing else to this chat, so an open question
  // from a run with no other message here is a helper's. It is matched only while exactly one of
  // that bot's helpers was working when it came, since the question does not say which asked.
  const turnRuns = new Set(
    messages.flatMap((message) =>
      message.runId && !message.blocks.every((block) => block.kind === "ask")
        ? [message.runId]
        : [],
    ),
  );
  for (const message of messages) {
    if (message.role !== "bot" || !message.runId || turnRuns.has(message.runId)) continue;
    if (!hasPendingAsk(message)) continue;
    if (answerableAskIds && !answerableAskIds.has(message.id)) continue;
    const working = [...byAgent.values()].filter(
      (task) =>
        task.run === "working" &&
        task.createdAt <= message.createdAt &&
        (!message.botId || !task.botId || task.botId === message.botId),
    );
    if (working.length === 1 && working[0]) working[0].ask = message;
  }
  // Latest activity first; among equals, the newest card.
  return [...byAgent.values()].reverse().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Tasks that wait on the reader: a question, work to look at, or a failure. */
export function needsYouCount(tasks: readonly TaskThread[], resolved: ReadonlySet<string>) {
  return tasks.filter((task) => {
    const state = displayState(task, resolved);
    return state === "input" || state === "review" || state === "failed";
  }).length;
}

/** Where each task sits in the chat. */
type ChatTaskLayout = {
  /** Helper messages the chat leaves out: stopped tasks, tasks folded into another's line, and later cards of a task. */
  hidden: ReadonlySet<string>;
  /** The task each one's line is under: itself, or the first task its message started. */
  lead: ReadonlyMap<string, string>;
  /** Every task on a shared line, keyed by the line's first task, in chat order. */
  clusters: ReadonlyMap<string, readonly TaskThread[]>;
};

/**
 * The chat shows a task starting, and nothing more: the tasks one message started share a single
 * line under it, which opens to each of them, and a stopped task leaves the chat for the panel.
 */
export function chatTaskLayout(
  messages: readonly ThreadMessage[],
  tasks: readonly TaskThread[],
): ChatTaskLayout {
  const byAgent = new Map(tasks.map((task) => [task.agentId, task]));
  const groups = new Map<string, string[]>();
  const firstCard = new Map<string, string>();
  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.kind !== "subagent" || firstCard.has(block.agentId)) continue;
      firstCard.set(block.agentId, message.id);
      const task = byAgent.get(block.agentId);
      if (!task || task.run === "stopped") continue;
      // Each bot's tasks stay under that bot's own message, so a line never mixes whose they are.
      const key = task.root ? `${task.root.id}\n${task.botId ?? ""}` : task.agentId;
      const group = groups.get(key);
      if (group) group.push(task.agentId);
      else groups.set(key, [task.agentId]);
    }
  }
  const lead = new Map<string, string>();
  const clusters = new Map<string, TaskThread[]>();
  for (const [first, ...rest] of groups.values()) {
    if (!first) continue;
    lead.set(first, first);
    for (const id of rest) lead.set(id, first);
    if (rest.length) {
      clusters.set(
        first,
        [first, ...rest].flatMap((id) => {
          const task = byAgent.get(id);
          return task ? [task] : [];
        }),
      );
    }
  }
  const hidden = new Set<string>();
  for (const message of messages) {
    const helpers = message.blocks.filter((block) => block.kind === "subagent");
    if (!helpers.length || helpers.length !== message.blocks.length) continue;
    if (
      helpers.every(
        (block) =>
          byAgent.has(block.agentId) &&
          (lead.get(block.agentId) !== block.agentId ||
            firstCard.get(block.agentId) !== message.id),
      )
    )
      hidden.add(message.id);
  }
  return { hidden, lead, clusters };
}

/** The transcript without messages that live in task threads, in its folded groups too. */
export function withoutTaskMessages<
  T extends { messages: ThreadMessage[]; folded: ReadonlyMap<string, readonly ThreadMessage[]> },
>(transcript: T, ids: ReadonlySet<string>): T {
  if (!ids.size) return transcript;
  return {
    ...transcript,
    messages: transcript.messages.filter((message) => !ids.has(message.id)),
    folded: new Map(
      [...transcript.folded].map(([marker, kept]) => [
        marker,
        kept.filter((message) => !ids.has(message.id)),
      ]),
    ),
  };
}

function plainLines(text: string) {
  return text
    .split("\n")
    .map((line) =>
      line
        // List marks, headings and quotes go; a line that opens with a number keeps it.
        .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+/, "")
        .replace(/[*_`]/g, "")
        .trim(),
    )
    .filter(Boolean);
}

export type TaskStep = { text: string; state: "done" | "current" | "next"; note?: string };

/**
 * A helper's progress lines as steps: the last one is under way while it runs, and left undone
 * when it stopped or failed. An indented line under a step is that step's note.
 */
export function taskSteps(block: HelperBlock): TaskStep[] {
  const steps: { text: string; notes: string[] }[] = [];
  for (const raw of (block.progress ?? "").split("\n")) {
    const [text] = plainLines(raw);
    if (!text) continue;
    const last = steps.at(-1);
    if (last && /^(\s{2,}|\t)/.test(raw)) last.notes.push(text);
    else steps.push({ text, notes: [] });
  }
  const run = taskThreadState(block);
  return steps.map(({ text, notes }, index) => {
    const last = index === steps.length - 1;
    const state = last && run === "working" ? "current" : last && run !== "done" ? "next" : "done";
    return notes.length ? { text, state, note: notes.join(" ") } : { text, state };
  });
}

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

export function messageText(message: ThreadMessage) {
  return message.blocks
    .flatMap((block) => (block.kind === "text" ? [block.text] : []))
    .join("\n\n")
    .trim();
}
