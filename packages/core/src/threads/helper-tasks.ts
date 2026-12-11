import type { ThreadMessage } from "@rakazo/contracts";
import { helperCardState } from "../runs/run-state.js";

export type HelperBlock = Extract<ThreadMessage["blocks"][number], { kind: "subagent" }>;

/** How a helper's run ended, or that it is still running. */
type TaskRunState = "working" | "done" | "failed" | "stopped";

/**
 * What the user sees: a working task waiting on the user's answer needs input, and a finished
 * or failed one waits for review until marked done.
 */
export type TaskThreadState = "working" | "input" | "review" | "done" | "failed" | "stopped";

/** Something a task made that the reader can open: a picture, a file, or a page. */
export type TaskOutput = Extract<
  ThreadMessage["blocks"][number],
  { kind: "image" } | { kind: "file" } | { kind: "page" }
>;

/** One background helper as a thread: its latest card, what started it, outputs, and replies. */
export type TaskThread = {
  agentId: string;
  block: HelperBlock;
  /** The latest saved message holding the card; absent while only the turn's live card exists. */
  messageId?: string;
  /** Every saved card message id for this helper, so reply links to any card find it. */
  cardMessageIds: string[];
  botId?: string;
  /** The chat thread holding the card, so a reply stays bound to the conversation on screen. */
  threadId: string;
  run: TaskRunState;
  /** The user message whose turn started the helper; anchors clustering and Show in chat. */
  root?: ThreadMessage;
  /** User replies addressed to this helper's card, oldest first. */
  replies: ThreadMessage[];
  /** Deliverables linked from the helper's files message or card. */
  outputs: TaskOutput[];
  /** An unanswered question posted by this helper's exact run, while the helper is working. */
  ask?: ThreadMessage;
  createdAt: string;
  /** When the card last changed: its settlement timestamp or latest card timestamp. */
  cardAt: string;
  /** When the task ended, as recorded on settlement. */
  settledAt?: string;
  updatedAt: string;
};

export type ChatTaskLayout = {
  hidden: Set<string>;
  lead: Map<string, string>;
  clusters: Map<string, TaskThread[]>;
};

export function taskThreadState(block: HelperBlock): TaskRunState {
  if (block.status === "running") return "working";
  const { stopped, failed } = helperCardState(block);
  return stopped ? "stopped" : failed ? "failed" : "done";
}

/** What a thread shows: a finished or failed helper waits on the reader until marked done. */
export function taskDisplayState(
  task: Pick<TaskThread, "agentId" | "run" | "ask">,
  resolved: ReadonlySet<string>,
): TaskThreadState {
  if (task.run === "working" && task.ask) return "input";
  if (task.run === "failed") return resolved.has(task.agentId) ? "done" : "failed";
  if (task.run !== "done") return task.run;
  return resolved.has(task.agentId) ? "done" : "review";
}

function hasPendingAsk(message: ThreadMessage): boolean {
  return message.blocks.some(
    (block) =>
      block.kind === "ask" && block.status !== "answered" && !block.dismissed && !block.expired,
  );
}

export function isTaskOutput(block: ThreadMessage["blocks"][number]): block is TaskOutput {
  return block.kind === "image" || block.kind === "file" || block.kind === "page";
}

function isLiveCardId(messageId: string): boolean {
  return messageId.startsWith("subagent:");
}

function latestIso(dates: ReadonlyArray<string | undefined>): string {
  let best = "";
  let bestMs = -Infinity;
  for (const value of dates) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (!Number.isNaN(ms) ? ms >= bestMs : value > best) {
      best = value;
      bestMs = Number.isNaN(ms) ? bestMs : ms;
    }
  }
  return best;
}

/**
 * Derive task threads from a chat's loaded messages using server-recorded ids only:
 * `block.runId` links questions, `block.requestMessageId` (or matching `runId`) links the
 * starting request, `block.filesMessageId` links deliverables, and `block.completedAt`
 * records settlement time. Never guesses across unrelated runs or intervening messages.
 */
export function collectTaskThreads(
  messages: readonly ThreadMessage[],
  answerableAskIds?: ReadonlySet<string>,
): TaskThread[] {
  const byId = new Map<string, ThreadMessage>();
  const userByRunId = new Map<string, ThreadMessage>();
  for (const message of messages) {
    byId.set(message.id, message);
    if (message.role === "user" && message.runId && !userByRunId.has(message.runId)) {
      userByRunId.set(message.runId, message);
    }
  }

  const tasks: TaskThread[] = [];
  const byAgent = new Map<string, TaskThread>();

  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.kind !== "subagent") continue;
      const savedId = isLiveCardId(message.id) ? undefined : message.id;
      const existing = byAgent.get(block.agentId);
      const merged: HelperBlock = existing
        ? {
            ...block,
            runId: block.runId ?? existing.block.runId,
            requestMessageId: block.requestMessageId ?? existing.block.requestMessageId,
            completedAt: block.completedAt ?? existing.block.completedAt,
            filesMessageId: block.filesMessageId ?? existing.block.filesMessageId,
          }
        : block;
      const run = taskThreadState(merged);
      const settledAt =
        merged.completedAt ??
        (run !== "working" && existing && existing.run === "working"
          ? message.createdAt
          : existing?.settledAt);
      const cardAt = latestIso([existing?.cardAt, settledAt, message.createdAt]);
      const root =
        (merged.requestMessageId ? byId.get(merged.requestMessageId) : undefined) ??
        (message.runId ? userByRunId.get(message.runId) : undefined) ??
        existing?.root;

      if (existing) {
        existing.block = merged;
        if (savedId) {
          existing.messageId = savedId;
          if (!existing.cardMessageIds.includes(savedId)) existing.cardMessageIds.push(savedId);
        }
        existing.botId = message.botId ?? existing.botId;
        existing.threadId = message.threadId || existing.threadId;
        existing.run = run;
        existing.root = root;
        existing.settledAt = settledAt;
        existing.cardAt = cardAt;
      } else {
        const task: TaskThread = {
          agentId: block.agentId,
          block: merged,
          messageId: savedId,
          cardMessageIds: savedId ? [savedId] : [],
          botId: message.botId,
          threadId: message.threadId,
          run,
          root,
          replies: [],
          outputs: [],
          createdAt: message.createdAt,
          cardAt: cardAt || message.createdAt,
          settledAt,
          updatedAt: cardAt || message.createdAt,
        };
        byAgent.set(block.agentId, task);
        tasks.push(task);
      }
    }
  }

  if (!tasks.length) return tasks;

  const cardOwner = new Map<string, TaskThread>();
  const taskByRunId = new Map<string, TaskThread>();
  for (const task of tasks) {
    for (const id of task.cardMessageIds) cardOwner.set(id, task);
    if (task.block.runId) taskByRunId.set(task.block.runId, task);
  }

  for (const message of messages) {
    if (message.role === "user" && message.replyToMessageId) {
      const owner = cardOwner.get(message.replyToMessageId);
      if (owner) owner.replies.push(message);
    }
    if (
      message.role === "bot" &&
      message.runId &&
      hasPendingAsk(message) &&
      (!answerableAskIds || answerableAskIds.has(message.id))
    ) {
      const owner = taskByRunId.get(message.runId);
      if (owner && owner.run === "working") owner.ask = message;
    }
  }

  for (const task of tasks) {
    const outputs: TaskOutput[] = [];
    const seenSources = new Set<string>();
    const collectFrom = (sourceId: string | undefined) => {
      if (!sourceId || seenSources.has(sourceId)) return;
      seenSources.add(sourceId);
      const source = byId.get(sourceId);
      if (!source) return;
      for (const block of source.blocks) {
        if (isTaskOutput(block)) outputs.push(block);
      }
    };
    collectFrom(task.messageId);
    collectFrom(task.block.filesMessageId);
    task.outputs = outputs;
    task.updatedAt =
      latestIso([task.cardAt, task.ask?.createdAt, task.replies.at(-1)?.createdAt]) ||
      task.createdAt;
  }

  return tasks;
}

/** Tasks waiting on the reader: an unanswered question, a finished result to review, or a failure. */
export function needsYouCount(tasks: readonly TaskThread[], resolved: ReadonlySet<string>): number {
  let count = 0;
  for (const task of tasks) {
    const state = taskDisplayState(task, resolved);
    if (state === "input" || state === "review" || state === "failed") count += 1;
  }
  return count;
}

/**
 * Which helper cards stay visible in the chat transcript: stopped tasks leave the chat,
 * secondary cards of the same helper collapse into the first card, and helpers sharing one
 * starting request cluster onto the lead helper's line. Never hides bot replies or mixed cards.
 */
export function chatTaskLayout(
  messages: readonly ThreadMessage[],
  tasks: readonly TaskThread[],
): ChatTaskLayout {
  const byAgent = new Map(tasks.map((task) => [task.agentId, task]));
  const firstCard = new Map<string, string>();
  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.kind === "subagent" && !firstCard.has(block.agentId)) {
        firstCard.set(block.agentId, message.id);
      }
    }
  }

  const groups = new Map<string, string[]>();
  for (const task of tasks) {
    if (task.run === "stopped") continue;
    const key = task.root?.id ?? `solo:${task.agentId}`;
    const group = groups.get(key);
    if (group) group.push(task.agentId);
    else groups.set(key, [task.agentId]);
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
    ) {
      hidden.add(message.id);
    }
  }

  return { hidden, lead, clusters };
}

/** The transcript without hidden helper card messages, in folded groups too. */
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

function plainLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+/, "")
        .replace(/[*_`]/g, "")
        .trim(),
    )
    .filter(Boolean);
}

export type TaskStep = { text: string; state: "done" | "current" | "next"; note?: string };

/** Progress lines parsed into steps; indented lines attach as a note under the preceding step. */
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

export function taskMessageText(message: ThreadMessage): string {
  return message.blocks
    .flatMap((block) => (block.kind === "text" ? [block.text] : []))
    .join("\n\n")
    .trim();
}
