import type { GroupMember, ThreadMessage } from "@rakazo/contracts";
import { helperCardState, mentionedGroupBotIds } from "@rakazo/core";
import { createContext, use, useCallback, useState } from "react";

export type HelperBlock = Extract<ThreadMessage["blocks"][number], { kind: "subagent" }>;

/** How a helper's run ended, or that it is still running. */
export type TaskRunState = "working" | "done" | "failed" | "stopped";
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
  botId?: string;
  run: TaskRunState;
  /** The user's message the helper was started for; "Show in chat" goes to it. */
  root?: ThreadMessage;
  /** The user's replies to the helper and the bot's answer to each, oldest first. */
  replies: ThreadMessage[];
  /** A question the running helper put to the user in the chat, still unanswered. */
  ask?: ThreadMessage;
  /** Pictures, files and pages from the thread's answers, oldest first. */
  outputs: TaskOutput[];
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

function hasText(message: ThreadMessage) {
  return message.blocks.some((block) => block.kind === "text" && block.text.trim());
}

function hasPendingAsk(message: ThreadMessage) {
  return message.blocks.some(
    (block) =>
      block.kind === "ask" && block.status !== "answered" && !block.dismissed && !block.expired,
  );
}

type HandoffBlock = Extract<ThreadMessage["blocks"][number], { kind: "handoff" }>;

export function isHandoff(block: ThreadMessage["blocks"][number]): block is HandoffBlock {
  return block.kind === "handoff";
}

export function isOutput(block: ThreadMessage["blocks"][number]): block is TaskOutput {
  return block.kind === "image" || block.kind === "file" || block.kind === "page";
}

function isChatOnly(block: ThreadMessage["blocks"][number]) {
  return block.kind === "chart" || block.kind === "products" || block.kind === "app";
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
 * The bots a user's message wakes, as the server picks them: in a chat with several bots, the
 * ones it names, else the one whose message it replies to, else all of them.
 */
function wokenBots(
  message: ThreadMessage,
  members: readonly TaskBot[],
  byId: ReadonlyMap<string, ThreadMessage>,
): Set<string> | null {
  if (members.length < 2) return null;
  const named = mentionedGroupBotIds({
    text: messageText(message),
    members: members.map((member) => ({ id: member.id, name: member.name })),
  });
  if (named.length) return new Set(named);
  const parent = message.replyToMessageId ? byId.get(message.replyToMessageId) : undefined;
  const replied = parent?.role === "bot" ? parent.botId : undefined;
  if (replied && members.some((member) => member.id === replied)) return new Set([replied]);
  return null;
}

/** A user's reply to a task, waiting for the bot's answer. */
type WaitingReply = {
  task: TaskThread;
  bots: Set<string> | null;
  /** The run each bot answered from first. */
  runs: Map<string, string>;
};

function waitsOnBot(entry: WaitingReply, botId: string | undefined) {
  return !entry.bots || !botId || entry.bots.has(botId);
}

/**
 * A reply is answered by the first run its bot answers it from: that run's messages are the
 * answer, and a later run of the same bot answers something else, so the reply stops waiting.
 */
function settleWaiting(waiting: WaitingReply[], botId: string | undefined, runId: string) {
  const key = botId ?? "";
  for (;;) {
    const index = waiting.findIndex((entry) => waitsOnBot(entry, botId));
    const entry = waiting[index];
    if (!entry) return;
    const first = entry.runs.get(key);
    if (!first) {
      entry.runs.set(key, runId);
      return;
    }
    if (first === runId) return;
    if (entry.bots && botId && entry.bots.size > 1) entry.bots.delete(botId);
    else waiting.splice(index, 1);
  }
}

/**
 * Every helper in a chat, newest first. A running helper's live card and the saved message that
 * replaces it have different ids, so the agent id is what ties them together.
 *
 * In a chat with several bots each task is its bot's: `members` lets the replies be told apart.
 * A user message that replies to a helper's card belongs to its thread, and so do the messages of
 * the run that answers it: the first run of a bot that message woke, whatever else came between.
 */
export function collectTaskThreads(
  messages: readonly ThreadMessage[],
  members: readonly TaskBot[] = [],
): TaskThread[] {
  const byId = new Map(messages.map((message) => [message.id, message]));
  const byAgent = new Map<string, TaskThread>();
  // The user message that could have started each bot's next helper, and the runs that bot has
  // posted from since: a helper started from a second run came from something else, like a routine.
  const lastUser = new Map<string | undefined, { message: ThreadMessage; runs: Set<string> }>();
  const anyBot = members.length < 2;
  for (const message of messages) {
    if (message.role === "user") {
      const woken = wokenBots(message, members, byId);
      const keys = anyBot ? [undefined] : woken ? [...woken] : members.map((m) => m.id);
      for (const key of keys) lastUser.set(key, { message, runs: new Set() });
      continue;
    }
    if (message.runId) lastUser.get(anyBot ? undefined : message.botId)?.runs.add(message.runId);
    for (const block of message.blocks) {
      if (block.kind !== "subagent") continue;
      const previous = byAgent.get(block.agentId);
      const start = lastUser.get(anyBot ? undefined : message.botId);
      byAgent.delete(block.agentId);
      byAgent.set(block.agentId, {
        agentId: block.agentId,
        block,
        messageId: message.id.startsWith("subagent:")
          ? previous?.messageId
          : (previous?.messageId ?? message.id),
        botId: message.botId ?? previous?.botId,
        run: taskThreadState(block),
        root: previous ? previous.root : start && start.runs.size < 2 ? start.message : undefined,
        replies: [],
        outputs: [],
        createdAt: previous?.createdAt ?? message.createdAt,
        cardAt: message.createdAt,
        updatedAt: message.createdAt,
      });
    }
  }
  const byMessage = new Map<string, TaskThread>();
  for (const task of byAgent.values()) if (task.messageId) byMessage.set(task.messageId, task);
  // A helper asks from a run that posts nothing else here, so its messages never answer a reply.
  const turnRuns = new Set(
    messages.flatMap((message) =>
      message.runId && !message.blocks.every((block) => block.kind === "ask")
        ? [message.runId]
        : [],
    ),
  );
  // Replies waiting for their answer, oldest first, and the runs that answered one.
  const waiting: WaitingReply[] = [];
  const answering = new Map<string, TaskThread>();
  for (const message of messages) {
    if (message.role === "user") {
      const parent = message.replyToMessageId ? byMessage.get(message.replyToMessageId) : undefined;
      if (!parent) continue;
      parent.replies.push(message);
      const named = wokenBots(message, members, byId);
      waiting.push({
        task: parent,
        bots: named ?? (parent.botId && !anyBot ? new Set([parent.botId]) : null),
        runs: new Map(),
      });
      continue;
    }
    if (message.role !== "bot") continue;
    if (message.runId && turnRuns.has(message.runId) && !answering.has(message.runId)) {
      settleWaiting(waiting, message.botId, message.runId);
    }
    // Cards the thread cannot draw stay in the chat, whole, for the next message to answer.
    if (message.blocks.some(isChatOnly)) continue;
    const handoff = message.blocks.find(isHandoff);
    if (!handoff && !hasText(message) && !message.blocks.some(isOutput)) continue;
    let task = message.runId ? answering.get(message.runId) : undefined;
    if (!task) {
      const index = waiting.findIndex((entry) => waitsOnBot(entry, message.botId));
      const entry = waiting[index];
      if (!entry) continue;
      task = entry.task;
      if (message.runId) answering.set(message.runId, task);
      // A reply that woke several bots waits for each of them.
      if (entry.bots && message.botId && entry.bots.size > 1) entry.bots.delete(message.botId);
      else waiting.splice(index, 1);
    }
    task.replies.push(message);
    // A bot that hands the reply on to another bot in the group leaves the answer to that bot.
    if (handoff) waiting.push({ task, bots: new Set([handoff.toBotId]), runs: new Map() });
  }
  for (const task of byAgent.values()) {
    const last = task.replies.at(-1);
    if (last && last.createdAt > task.updatedAt) task.updatedAt = last.createdAt;
    task.outputs = task.replies.flatMap((reply) =>
      reply.role === "bot" ? reply.blocks.filter(isOutput) : [],
    );
  }
  // A helper asks from its own run, which posts nothing else to this chat, so an open question
  // from a run with no other message here is a helper's. It is matched only while exactly one of
  // that bot's helpers was working when it came, since the question does not say which asked.
  for (const message of messages) {
    if (message.role !== "bot" || !message.runId || turnRuns.has(message.runId)) continue;
    if (!hasPendingAsk(message)) continue;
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
export type ChatTaskLayout = {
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

/** Messages that live in a task's thread rather than in the chat. */
export function taskThreadReplyIds(tasks: readonly TaskThread[]): Set<string> {
  return new Set(tasks.flatMap((task) => task.replies.map((reply) => reply.id)));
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

/** The current step: the latest progress while working, else the result's first line. */
export function taskStatusLine(block: HelperBlock): string {
  const line =
    block.status === "running"
      ? taskSteps(block).at(-1)?.text
      : plainLines(helperCardState(block).body)[0];
  return line ?? block.task;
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

/** The result's opening paragraph, which the chat shows under the thread's row. */
export function taskResultLead(block: HelperBlock): string {
  if (taskThreadState(block) !== "done") return "";
  return (
    helperCardState(block)
      .body.trim()
      .split(/\n\s*\n/)[0] ?? ""
  );
}

const RESOLVED_KEY = "rakazo:resolved-tasks";

/** Tasks the user marked done, remembered on this device. */
export function useResolvedTasks() {
  const [resolved, setResolved] = useState<ReadonlySet<string>>(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(RESOLVED_KEY) ?? "[]");
      return new Set(Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : []);
    } catch {
      return new Set();
    }
  });
  const toggle = useCallback((agentId: string) => {
    setResolved((current) => {
      const next = new Set(current);
      if (!next.delete(agentId)) next.add(agentId);
      try {
        localStorage.setItem(RESOLVED_KEY, JSON.stringify([...next].slice(-500)));
      } catch {
        // Private windows can refuse storage; the choice still holds for this visit.
      }
      return next;
    });
  }, []);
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
