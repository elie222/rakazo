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

/** The same deliverables the server can forward from a helper to its parent chat. */
const outputKinds = ["image", "file", "page", "chart", "products", "app"] as const;
export type TaskOutput = Extract<
  ThreadMessage["blocks"][number],
  { kind: (typeof outputKinds)[number] }
>;

/** One background helper as a thread: its latest card, what started it, outputs, and replies. */
export type TaskThread = {
  id: string;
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
  /** User replies to the helper's card and the bot's answers to those replies, oldest first. */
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
  byRequest: Map<string, TaskThread[]>;
};

export function taskThreadState(block: HelperBlock): TaskRunState {
  if (block.status === "running") return "working";
  const { stopped, failed } = helperCardState(block);
  return stopped ? "stopped" : failed ? "failed" : "done";
}

/** What a thread shows: a finished or failed helper waits on the reader until marked done. */
export function taskDisplayState(
  task: Pick<TaskThread, "id" | "run" | "ask">,
  resolved: ReadonlySet<string>,
): TaskThreadState {
  if (task.run === "working" && task.ask) return "input";
  if (task.run === "working" || task.run === "stopped") return task.run;
  if (resolved.has(task.id)) return "done";
  return task.run === "failed" ? "failed" : "review";
}

export function liveHelperMessageId(agentId: string, runId: string | null | undefined): string {
  return `subagent:${JSON.stringify([runId ?? null, agentId])}`;
}

export function taskThreadId(
  block: HelperBlock,
  message: { id: string; runId?: string; threadId?: string },
): string {
  if (block.runId) return `helper:${block.runId}`;
  if (message.runId) return liveHelperMessageId(block.agentId, message.runId);
  return `card:${JSON.stringify([message.threadId, message.id, block.agentId])}`;
}

function hasPendingAsk(message: ThreadMessage): boolean {
  return message.blocks.some(
    (block) =>
      block.kind === "ask" && block.status !== "answered" && !block.dismissed && !block.expired,
  );
}

export function isTaskOutput(block: ThreadMessage["blocks"][number]): block is TaskOutput {
  return outputKinds.some((kind) => kind === block.kind);
}

function latestIso(base: string, ...dates: (string | undefined)[]): string {
  let latest = base;
  for (const date of dates) {
    if (date && Date.parse(date) > Date.parse(latest)) latest = date;
  }
  return latest;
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

  const byTask = new Map<string, TaskThread>();

  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.kind !== "subagent") continue;
      const savedId = message.id.startsWith("subagent:") ? undefined : message.id;
      const id = taskThreadId(block, message);
      const existing = byTask.get(id);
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
      const cardAt = latestIso(message.createdAt, existing?.cardAt, settledAt);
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
          id,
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
          cardAt,
          settledAt,
          updatedAt: cardAt,
        };
        byTask.set(id, task);
      }
    }
  }

  const tasks = [...byTask.values()];
  if (!tasks.length) return tasks;

  const cardOwner = new Map<string, TaskThread>();
  const taskByRunId = new Map<string, TaskThread>();
  for (const task of tasks) {
    for (const id of task.cardMessageIds) {
      if (!cardOwner.has(id)) cardOwner.set(id, task);
    }
    if (task.block.runId) taskByRunId.set(task.block.runId, task);
  }

  for (const message of messages) {
    if (message.replyToMessageId) {
      const source = byId.get(message.replyToMessageId);
      const cardId =
        message.role === "user"
          ? message.replyToMessageId
          : message.role === "bot" && source?.role === "user"
            ? source.replyToMessageId
            : undefined;
      const owner = cardId ? cardOwner.get(cardId) : undefined;
      if (owner && (message.role === "user" || message.botId === owner.botId)) {
        owner.replies.push(message);
      }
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
    const sources = new Set([task.messageId, task.block.filesMessageId]);
    for (const id of sources) {
      const source = id && byId.get(id);
      if (source) task.outputs.push(...source.blocks.filter(isTaskOutput));
    }
    task.updatedAt = latestIso(task.cardAt, task.ask?.createdAt, task.replies.at(-1)?.createdAt);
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

/** Anchor rows to visible requests. Keep the first card in place when its request is off-page. */
export function chatTaskLayout(
  messages: readonly ThreadMessage[],
  tasks: readonly TaskThread[],
): ChatTaskLayout {
  const visible = new Set(messages.map((message) => message.id));
  const byRequest = new Map<string, TaskThread[]>();
  const unanchored = new Set<string>();
  for (const task of tasks) {
    if (task.run === "stopped") continue;
    if (!task.root || !visible.has(task.root.id)) {
      unanchored.add(task.id);
      continue;
    }
    const group = byRequest.get(task.root.id);
    if (group) group.push(task);
    else byRequest.set(task.root.id, [task]);
  }

  const hidden = new Set<string>();
  for (const message of messages) {
    if (!message.blocks.length) continue;
    let hide = true;
    for (const block of message.blocks) {
      if (block.kind !== "subagent" || unanchored.delete(taskThreadId(block, message)))
        hide = false;
    }
    if (hide) hidden.add(message.id);
  }
  return { hidden, byRequest };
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
