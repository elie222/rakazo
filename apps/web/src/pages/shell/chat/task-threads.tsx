import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { GroupMember, ThreadMessage } from "@rakazo/contracts";
import { formatTimeSeparator, helperCardState, mentionedGroupBotIds } from "@rakazo/core";
import {
  BotAvatar,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  OptionSelect,
} from "@rakazo/ui-web";
import { cn } from "@rakazo/ui-web/lib/utils";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  CornerDownLeft,
  Ellipsis,
  FileText,
  ImageIcon,
  NotebookText,
  Paperclip,
  Plus,
  Search,
  X,
} from "lucide-react";
import type { ReactNode } from "react";
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ArtifactTarget } from "../../../lib/pages/artifact-open";
import { useArtifactImage } from "../../../lib/pages/use-artifact-image";
import { useNearViewport } from "../../../lib/use-near-viewport";
import { HoldToTalkControls, HoldToTalkStrip, useHoldToTalk } from "../composer/hold-to-talk";

type HelperBlock = Extract<ThreadMessage["blocks"][number], { kind: "subagent" }>;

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
  /** The user's message the helper was started for, shown at the top of its thread. */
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

/** What a thread shows: a finished helper reads as ready for review until it is resolved. */
export function displayState(task: TaskThread, resolved: ReadonlySet<string>): TaskThreadState {
  if (task.run === "working" && task.ask) return "input";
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

function isHandoff(block: ThreadMessage["blocks"][number]): block is HandoffBlock {
  return block.kind === "handoff";
}

function isOutput(block: ThreadMessage["blocks"][number]): block is TaskOutput {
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
  // Replies waiting for their answer, oldest first, and the runs that answered one.
  const waiting: { task: TaskThread; bots: Set<string> | null }[] = [];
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
      });
      continue;
    }
    if (message.role !== "bot") continue;
    const handoff = message.blocks.find(isHandoff);
    if (!handoff && !hasText(message) && !message.blocks.some(isOutput)) continue;
    let task = message.runId ? answering.get(message.runId) : undefined;
    if (!task) {
      const index = waiting.findIndex(
        ({ bots }) => !bots || !message.botId || bots.has(message.botId),
      );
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
    if (handoff) waiting.push({ task, bots: new Set([handoff.toBotId]) });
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
  /** Helper messages the chat leaves out: stopped tasks, and tasks folded into another's line. */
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
  const seen = new Set<string>();
  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.kind !== "subagent" || seen.has(block.agentId)) continue;
      seen.add(block.agentId);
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
        (block) => byAgent.has(block.agentId) && lead.get(block.agentId) !== block.agentId,
      )
    )
      hidden.add(message.id);
  }
  return { hidden, lead, clusters };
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
export const TaskThreadsContext = createContext<{
  selectedId: string | null;
  open: (agentId: string) => void;
  resolved: ReadonlySet<string>;
  /** Working tasks whose question waits in the chat. */
  needsInput?: ReadonlySet<string>;
  /** Which tasks share a line in the chat, and which stay out of it. */
  layout?: ChatTaskLayout;
} | null>(null);

export function useTaskThreads() {
  return use(TaskThreadsContext);
}

function StateLabel({ state }: { state: TaskThreadState }) {
  switch (state) {
    case "working":
      return <Trans>Working</Trans>;
    case "input":
      return <Trans>Needs input</Trans>;
    case "review":
      return <Trans>Ready for review</Trans>;
    case "stopped":
      return <Trans>Stopped</Trans>;
    case "failed":
      return <Trans>Failed</Trans>;
    default:
      return <Trans>Done</Trans>;
  }
}

/** Whose task it is, in a chat with several bots: the bot's face and name, quietly. */
function BotMark({ bot, small, className }: { bot: TaskBot; small?: boolean; className?: string }) {
  const { t } = useLingui();
  return (
    <span
      data-testid="task-thread-bot"
      className={cn("inline-flex min-w-0 items-center gap-1.5 align-top", className)}
    >
      <BotAvatar
        color={bot.color}
        avatarSet={bot.avatarSet}
        identity={bot.id}
        size={small ? 14 : 16}
        className={bot.removed ? "opacity-50 grayscale" : undefined}
      />
      <span className="truncate" dir="auto">
        {bot.name || t`Removed bot`}
      </span>
    </span>
  );
}

function BotBubble({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "w-fit max-w-[88%] rounded-2xl bg-muted px-4 py-2.5 text-body-lg text-foreground wrap-anywhere",
        className,
      )}
      dir="auto"
    >
      {children}
    </div>
  );
}

function UserBubble({ children }: { children: ReactNode }) {
  return (
    <div
      className="ms-auto w-fit max-w-[85%] whitespace-pre-wrap rounded-2xl bg-chat-user px-4 py-2.5 text-body-lg text-chat-user-foreground wrap-anywhere"
      dir="auto"
    >
      {children}
    </div>
  );
}

function messageText(message: ThreadMessage) {
  return message.blocks
    .flatMap((block) => (block.kind === "text" ? [block.text] : []))
    .join("\n\n")
    .trim();
}

function rowState(block: HelperBlock, threads: ReturnType<typeof useTaskThreads>): TaskThreadState {
  const run = taskThreadState(block);
  if (run === "done") return threads?.resolved.has(block.agentId) ? "done" : "review";
  return run === "working" && threads?.needsInput?.has(block.agentId) ? "input" : run;
}

// A shared line remembers it was opened while its cards are replaced by their saved messages.
const openClusters = new Set<string>();

/**
 * A helper in the chat: one quiet line under the message that started it, the task's name and
 * its state in a muted word. Only a question waiting on the reader takes a colour. Everything
 * else, the result included, stays in the thread. Tasks one message started share a line, and a
 * stopped task leaves the chat.
 */
export function TaskThreadRow({ block }: { block: HelperBlock }) {
  const threads = useTaskThreads();
  const lead = threads?.layout?.lead.get(block.agentId);
  const cluster = threads?.layout?.clusters.get(block.agentId);
  if (threads && taskThreadState(block) === "stopped") return null;
  if (lead && lead !== block.agentId) return null;
  if (cluster) return <TaskCluster lead={block.agentId} tasks={cluster} />;
  return <TaskLine block={block} />;
}

function TaskLine({ block, className }: { block: HelperBlock; className?: string }) {
  const threads = useTaskThreads();
  const state = rowState(block, threads);
  const selected = threads?.selectedId === block.agentId;
  return (
    <div data-testid="task-thread" className={cn("flex min-w-0", className)}>
      <button
        type="button"
        data-testid="task-thread-row"
        aria-pressed={selected}
        onClick={() => threads?.open(block.agentId)}
        className={cn(
          "group/row relative flex max-w-full min-w-0 cursor-pointer items-baseline gap-2 rounded-lg px-4 py-0.5 text-start text-body text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
          selected && "text-foreground",
        )}
      >
        <Elbow />
        <span className="min-w-0 truncate" dir="auto">
          {block.name}
        </span>
        <span
          data-testid="task-thread-state"
          className={cn(
            "shrink-0 whitespace-nowrap text-faint-foreground",
            state === "input" && "text-warning",
            state === "failed" && "text-destructive",
          )}
        >
          <StateLabel state={state} />
        </span>
      </button>
    </div>
  );
}

/** A thin curved line, like an L, from whatever sits above down into the line's text. */
function Elbow() {
  return (
    <span
      aria-hidden="true"
      data-testid="task-elbow"
      className="pointer-events-none absolute start-[4px] bottom-[10px] h-[18px] w-[9px] rounded-es-[8px] border-s-[1.5px] border-b-[1.5px] border-faint-foreground/60"
    />
  );
}

/** "3 tasks · 1 needs you": what the line holds, and the one thing about it that matters. */
function ClusterSummary({ states, end }: { states: TaskThreadState[]; end: ReactNode }) {
  const count = (...wanted: TaskThreadState[]) =>
    states.filter((state) => wanted.includes(state)).length;
  const input = count("input");
  const failed = count("failed");
  const waiting = input + failed + count("review");
  const working = count("working");
  const tone =
    input > 0 ? "text-warning" : failed > 0 && waiting === failed ? "text-destructive" : undefined;
  return (
    <>
      <span className="shrink-0 whitespace-nowrap">
        <Plural value={states.length} one="# task" other="# tasks" />
      </span>
      <span
        data-testid="task-cluster-state"
        className={cn("inline-flex min-w-0 items-center text-faint-foreground", tone)}
      >
        <span aria-hidden="true" className="me-2 shrink-0 text-faint-foreground">
          ·
        </span>
        <span className="min-w-0 truncate">
          {waiting > 0 ? (
            <Plural value={waiting} one="# needs you" other="# need you" />
          ) : working > 0 ? (
            <Plural value={working} one="# working" other="# working" />
          ) : (
            <Trans>All done</Trans>
          )}
        </span>
        {end}
      </span>
    </>
  );
}

function TaskCluster({ lead, tasks }: { lead: string; tasks: readonly TaskThread[] }) {
  const threads = useTaskThreads();
  // Keyed by the message and bot, not the first task, so stopping that task keeps the line open.
  const first = tasks[0];
  const key = first?.root ? `${first.root.id}\n${first.botId ?? ""}` : lead;
  const [open, setOpen] = useState(() => openClusters.has(key));
  const states = tasks.map((task) => rowState(task.block, threads));
  return (
    <div data-testid="task-cluster" className="flex min-w-0 flex-col">
      <button
        type="button"
        data-testid="task-cluster-toggle"
        aria-expanded={open}
        onClick={() => {
          if (open) openClusters.delete(key);
          else openClusters.add(key);
          setOpen(!open);
        }}
        className="relative flex w-fit max-w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-4 py-0.5 text-start text-body text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
      >
        <Elbow />
        <ClusterSummary
          states={states}
          end={
            <ChevronDown
              aria-hidden
              size={14}
              strokeWidth={1.75}
              className={cn(
                "ms-2 shrink-0 text-faint-foreground transition-transform motion-reduce:transition-none",
                open ? "" : "-rotate-90 rtl:rotate-90",
              )}
            />
          }
        />
      </button>
      {open ? (
        <div className="flex flex-col pt-0.5">
          {tasks.map((task) => (
            <TaskLine key={task.agentId} block={task.block} className="ps-3" />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Spinning arcs and dots, still when the reader asks for less motion. */
function StepIcon({ state }: { state: "done" | "current" | "next" }) {
  if (state === "done")
    return (
      <Check
        aria-hidden
        size={15}
        strokeWidth={2}
        className="mt-[2.5px] shrink-0 text-faint-foreground"
      />
    );
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 18 18"
      className={cn(
        "mt-[2.5px] size-[15px] shrink-0 text-faint-foreground",
        state === "current" && "motion-safe:animate-spin text-muted-foreground",
      )}
    >
      <circle
        cx="9"
        cy="9"
        r="7.25"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeDasharray={state === "current" ? "34 46" : "1.6 3.2"}
      />
    </svg>
  );
}

function StepRow({ step, className }: { step: TaskStep; className?: string }) {
  return (
    <li className={cn("flex items-start gap-2", className)} dir="auto">
      <StepIcon state={step.state} />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span
          className={cn(
            "text-body",
            step.state === "current" ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {step.text}
        </span>
        {step.note ? <span className="text-body-sm text-faint-foreground">{step.note}</span> : null}
      </span>
    </li>
  );
}

/**
 * The thread's steps: how many are done, and each one with its mark. Folded, only the step under
 * way shows; the rest slide open below the count, still for readers who ask for less motion.
 */
function Checklist({ steps, defaultOpen }: { steps: TaskStep[]; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const done = steps.filter((step) => step.state === "done").length;
  const current = steps.find((step) => step.state === "current");
  const rest = steps.filter((step) => step !== current);
  return (
    <div data-testid="task-thread-steps">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-fit cursor-pointer items-center gap-1.5 rounded-md text-start text-body text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
      >
        <Trans>
          {done} of {steps.length} steps done
        </Trans>
        <ChevronDown
          aria-hidden
          size={14}
          strokeWidth={1.8}
          className={cn(
            "shrink-0 transition-transform duration-200 motion-reduce:transition-none",
            !open && "-rotate-90 rtl:rotate-90",
          )}
        />
      </button>
      <div
        inert={!open}
        className={cn(
          "grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
          open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
        )}
      >
        <ol className="flex min-h-0 flex-col gap-1.5 overflow-hidden">
          {rest.map((step, index) => (
            <StepRow
              key={`${index}:${step.text}`}
              step={step}
              className={index === 0 ? "pt-2" : undefined}
            />
          ))}
        </ol>
      </div>
      {current ? (
        <ol className="pt-1.5">
          <StepRow step={current} />
        </ol>
      ) : null}
    </div>
  );
}

function TypingDots() {
  const { t } = useLingui();
  return (
    <div
      role="status"
      aria-label={t`Working`}
      className="flex w-fit items-center gap-1.5 rounded-full bg-muted px-4 py-3.5"
    >
      {[0, 160, 320].map((delay) => (
        <span
          key={delay}
          aria-hidden="true"
          style={{ animationDelay: `${delay}ms` }}
          className="size-2 rounded-full bg-muted-foreground motion-safe:animate-[rkPulse_1.2s_ease-in-out_infinite]"
        />
      ))}
    </div>
  );
}

/** Hold-to-talk is offered where the account can dictate; transcribe picks the server's recognizer. */
export type TaskVoice = { transcribe?: boolean };

/**
 * A rounded box like the chat's composer, for a reply in a thread or a new task: files on the
 * left, then the words, then the microphone while it is empty and the send key once it is not.
 */
function ReplyBox({
  placeholder,
  onSend,
  testId,
  voice,
  attachFiles = false,
}: {
  placeholder: string;
  onSend?: (text: string, files: File[]) => Promise<unknown>;
  testId: string;
  voice?: TaskVoice | null;
  attachFiles?: boolean;
}) {
  const { t } = useLingui();
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const disabled = !onSend;
  const talk = useHoldToTalk({
    transcribe: voice?.transcribe,
    disabled: disabled || sending || !voice,
    // Dictated words join the draft for the reader to check and send.
    onText: (heard) => {
      setText((current) => (current.trim() ? `${current.trimEnd()} ${heard}` : heard));
      field.current?.focus();
    },
  });
  const empty = !text.trim() && files.length === 0;
  async function send() {
    const value = text.trim();
    if ((!value && files.length === 0) || !onSend || sending) return;
    setSending(true);
    setFailed(false);
    try {
      await onSend(value, files);
      setText("");
      setFiles([]);
    } catch {
      setFailed(true);
    } finally {
      setSending(false);
    }
  }
  return (
    <form
      data-testid={testId}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <div className="flex flex-col rounded-[22px] border border-border bg-background py-1.5 shadow-xs transition-colors duration-150 focus-within:border-ring motion-reduce:transition-none">
        {files.length ? (
          <ul className="flex flex-wrap gap-1.5 px-3 pt-1.5 pb-1">
            {files.map((file, index) => (
              <li
                key={`${index}:${file.name}`}
                className="flex max-w-full items-center gap-1.5 rounded-full bg-muted py-1 ps-2.5 pe-1 text-body-sm text-foreground"
              >
                <Paperclip aria-hidden size={13} strokeWidth={1.8} className="shrink-0" />
                <span className="min-w-0 truncate" dir="auto">
                  {file.name}
                </span>
                <button
                  type="button"
                  aria-label={t`Remove ${file.name}`}
                  onClick={() => setFiles((current) => current.filter((_, i) => i !== index))}
                  className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <X aria-hidden size={12} strokeWidth={2} />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="flex items-end gap-1 px-1.5">
          {attachFiles ? (
            <>
              <button
                type="button"
                aria-label={t`Add files`}
                disabled={disabled || sending || talk.recording !== null}
                onClick={() => fileInput.current?.click()}
                className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-foreground/75 hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
              >
                <Plus aria-hidden size={19} strokeWidth={1.8} />
              </button>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                onChange={(event) => {
                  const picked = [...(event.target.files ?? [])];
                  if (picked.length) setFiles((current) => [...current, ...picked]);
                  event.target.value = "";
                }}
              />
            </>
          ) : (
            <span className="w-2 shrink-0" />
          )}
          {talk.recording ? (
            <div className="flex min-h-8 min-w-0 flex-1 items-center px-1">
              <HoldToTalkStrip talk={talk} />
            </div>
          ) : (
            <textarea
              ref={field}
              rows={1}
              value={text}
              disabled={disabled || sending}
              aria-label={placeholder}
              placeholder={placeholder}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void send();
                }
              }}
              className="max-h-40 min-h-8 flex-1 resize-none bg-transparent px-1 py-1 text-body-lg text-foreground outline-none [field-sizing:content] placeholder:text-muted-foreground disabled:cursor-not-allowed"
            />
          )}
          {voice && empty && !sending ? (
            <HoldToTalkControls talk={talk} disabled={disabled} />
          ) : (
            <button
              type="submit"
              aria-label={t`Send`}
              disabled={disabled || sending || empty}
              className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:text-foreground disabled:cursor-default disabled:hover:text-muted-foreground"
            >
              <CornerDownLeft aria-hidden size={18} strokeWidth={1.8} />
            </button>
          )}
        </div>
      </div>
      {failed ? (
        <p role="alert" className="px-4 pt-1.5 text-body-sm text-destructive">
          <Trans>Couldn't send. Try again.</Trans>
        </p>
      ) : null}
    </form>
  );
}

type PanelProps = {
  tasks: readonly TaskThread[];
  selectedId: string | null;
  onSelect: (agentId: string | null) => void;
  onClose: () => void;
  resolved: ReadonlySet<string>;
  onToggleResolved: (agentId: string) => void;
  onStop?: (task: TaskThread) => Promise<unknown>;
  /** Sends a reply to the helper's card; absent where the chat can't take one. */
  onReply?: (task: TaskThread, text: string, files: File[]) => Promise<unknown>;
  onShowInChat?: (messageId: string) => void;
  /** Dictation for the reply boxes; absent where the account can't dictate. */
  voice?: TaskVoice | null;
  /** Where pictures a task made are read from, for their thumbnails. */
  artifactTarget?: ArtifactTarget;
  /** The chat's bots, where it has several: each task shows whose it is. */
  members?: readonly TaskBot[];
  now?: Date;
};

/** The side panel's task view: this chat's threads, or one thread as its own chat. */
export function TaskThreadsPanel(props: PanelProps) {
  const selected = props.tasks.find((task) => task.agentId === props.selectedId);
  // Each view settles in with a short fade, which readers who ask for less motion don't get.
  const enter = "motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-200";
  if (selected)
    return (
      <div key={selected.agentId} className={cn("flex min-h-full flex-col", enter)}>
        <TaskThreadView task={selected} {...props} />
      </div>
    );
  return (
    <div key="list" className={cn("flex min-h-full flex-col", enter)}>
      <TaskThreadList {...props} />
    </div>
  );
}

/** A picture's own thumbnail, loaded once it scrolls near. */
function ImageThumb({
  target,
  output,
}: {
  target: ArtifactTarget;
  output: Extract<TaskOutput, { kind: "image" }>;
}) {
  const box = useRef<HTMLSpanElement>(null);
  const visible = useNearViewport(box);
  const src = useArtifactImage(target, output.artifactId, visible);
  return (
    <span ref={box} className="contents">
      {src ? (
        <img src={src} alt="" className="size-full object-cover" />
      ) : (
        <ImageIcon aria-hidden size={16} strokeWidth={1.6} />
      )}
    </span>
  );
}

/** What a task made, one quiet row each: a picture's own thumbnail, or the kind of file or page. */
function OutputTiles({
  outputs,
  target,
  className,
}: {
  outputs: readonly TaskOutput[];
  target?: ArtifactTarget;
  className?: string;
}) {
  return (
    <ul data-testid="task-thread-outputs" className={cn("flex flex-col gap-1", className)}>
      {outputs.map((output, index) => {
        const label = output.kind === "page" ? output.title : output.name;
        return (
          <li
            key={`${index}:${label}`}
            className="flex w-fit max-w-full items-center gap-2.5 rounded-xl bg-muted/50 py-2 ps-2.5 pe-3.5"
          >
            <span className="flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-sm text-muted-foreground">
              {output.kind === "image" && target ? (
                <ImageThumb target={target} output={output} />
              ) : output.kind === "image" ? (
                <ImageIcon aria-hidden size={16} strokeWidth={1.6} />
              ) : output.kind === "page" ? (
                <NotebookText aria-hidden size={16} strokeWidth={1.6} />
              ) : (
                <FileText aria-hidden size={16} strokeWidth={1.6} />
              )}
            </span>
            <span className="min-w-0 truncate text-body text-foreground" dir="auto">
              {label}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

const iconButton =
  "flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-foreground/80 outline-none transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent motion-reduce:transition-none";

/** The bot a task belongs to, where the chat has several. */
function taskBot(task: TaskThread, members: readonly TaskBot[] | undefined) {
  return members && members.length > 1
    ? members.find((member) => member.id === task.botId)
    : undefined;
}

function TaskThreadView({
  task,
  onSelect,
  onClose,
  resolved,
  onToggleResolved,
  onStop,
  onReply,
  onShowInChat,
  voice,
  artifactTarget,
  members,
}: PanelProps & { task: TaskThread }) {
  const { t, i18n } = useLingui();
  const [stopping, setStopping] = useState(false);
  const state = displayState(task, resolved);
  const working = task.run === "working";
  const steps = taskSteps(task.block);
  const { body } = helperCardState(task.block);
  const locale = i18n.locale || "en";
  const labels = { today: t`Today`, yesterday: t`Yesterday` };
  const endRef = useRef<HTMLDivElement>(null);
  const replyCount = task.replies.length;
  const owner = taskBot(task, members);
  // A thread opens on its latest message, as a chat does, and follows new replies.
  useEffect(() => {
    let scroller = endRef.current?.parentElement ?? null;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY))
      scroller = scroller.parentElement;
    const frame = requestAnimationFrame(() => {
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    });
    return () => cancelAnimationFrame(frame);
  }, [replyCount]);
  const time = (at: string) =>
    new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(new Date(at));
  const checklist = steps.length ? <Checklist steps={steps} defaultOpen={working} /> : null;
  const ask =
    state === "input" && task.ask ? (
      <div
        data-testid="task-thread-ask"
        className="flex items-center gap-2.5 text-body text-muted-foreground"
      >
        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-warning" />
        <span className="min-w-0 flex-1" dir="auto">
          <Trans>Waiting for your answer in the chat.</Trans>
        </span>
        {onShowInChat ? (
          <Button
            variant="secondary"
            size="sm"
            className="shrink-0"
            onClick={() => task.ask && onShowInChat(task.ask.id)}
          >
            <Trans>Answer</Trans>
          </Button>
        ) : null}
      </div>
    ) : null;
  const result =
    task.run === "done" && body ? (
      <div className="flex flex-col gap-1.5">
        <p className="ps-1 text-body-sm text-faint-foreground">{time(task.cardAt)}</p>
        <BotBubble>
          <div data-testid="task-thread-body">
            <ChatMarkdown>{body}</ChatMarkdown>
          </div>
        </BotBubble>
      </div>
    ) : null;
  const replies = task.replies.map((reply, i) => {
    const previous = task.replies[i - 1];
    const gap =
      new Date(reply.createdAt).getTime() - new Date(previous?.createdAt ?? task.cardAt).getTime();
    // In a chat with several bots, a reply from a bot other than the task's own says whose it is.
    const replier =
      reply.role === "bot" && owner && reply.botId !== owner.id
        ? members?.find((member) => member.id === reply.botId)
        : undefined;
    const text = messageText(reply);
    const made = reply.role === "bot" ? reply.blocks.filter(isOutput) : [];
    const handoff = reply.blocks.find(isHandoff);
    const handedTo = handoff ? members?.find((member) => member.id === handoff.toBotId) : undefined;
    return (
      <div key={reply.id} className="flex flex-col gap-2">
        {reply.role === "user" && (!previous || gap > 5 * 60_000) ? (
          <p className="pt-2 text-center text-label text-faint-foreground">
            {formatTimeSeparator(reply.createdAt, locale, labels)}
          </p>
        ) : null}
        {replier ? (
          <BotMark bot={replier} className="ps-1 text-body-sm text-muted-foreground" />
        ) : null}
        {handoff ? (
          <p
            data-testid="task-thread-handoff"
            className="flex items-center justify-center gap-1.5 py-1 text-body-sm text-muted-foreground"
          >
            {handedTo ? (
              <Trans>
                Handed to <BotMark bot={handedTo} />
              </Trans>
            ) : (
              <Trans>Handed to another bot</Trans>
            )}
          </p>
        ) : reply.role === "user" ? (
          <UserBubble>{text}</UserBubble>
        ) : text ? (
          <BotBubble>
            <ChatMarkdown>{text}</ChatMarkdown>
          </BotBubble>
        ) : null}
        {made.length ? <OutputTiles outputs={made} target={artifactTarget} /> : null}
      </div>
    );
  });
  const canReply = Boolean(onReply && task.messageId && !owner?.removed);
  return (
    <section
      data-testid="task-thread-detail"
      aria-label={task.block.name}
      className="-mb-[17px] flex min-h-full flex-col"
    >
      <header className="sticky top-0 z-10 -mx-5 flex items-center gap-1 bg-background px-3 pt-3 pb-3 md:pt-2 md:pb-4">
        <button
          type="button"
          aria-label={t`All tasks`}
          onClick={() => onSelect(null)}
          className={iconButton}
        >
          <ChevronLeft aria-hidden size={20} strokeWidth={1.75} />
        </button>
        <div className="min-w-0 flex-1 ps-0.5">
          <h2 className="truncate text-body-lg font-medium text-foreground" dir="auto">
            {task.block.name}
          </h2>
          <p
            data-testid="task-thread-status"
            className="flex min-w-0 items-center gap-1.5 text-body-sm text-muted-foreground"
          >
            {owner ? (
              <>
                <BotMark bot={owner} small />
                <span aria-hidden="true">·</span>
              </>
            ) : null}
            <span
              data-testid="task-thread-state"
              className={cn(
                "shrink-0",
                state === "input" && "text-warning",
                state === "failed" && "text-destructive",
              )}
            >
              <StateLabel state={state} />
            </span>
          </p>
        </div>
        {state === "review" ? (
          <Button
            size="sm"
            data-testid="task-thread-resolve"
            className="me-1 shrink-0"
            onClick={() => onToggleResolved(task.agentId)}
          >
            <Trans>Mark done</Trans>
          </Button>
        ) : null}
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={t`More`}
            render={<button type="button" className={iconButton} />}
          >
            <Ellipsis aria-hidden size={18} strokeWidth={1.75} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-auto min-w-44">
            {state === "done" ? (
              <DropdownMenuItem
                data-testid="task-thread-reopen"
                onClick={() => onToggleResolved(task.agentId)}
              >
                <Trans>Reopen</Trans>
              </DropdownMenuItem>
            ) : null}
            {onShowInChat && (task.root?.id ?? task.messageId) ? (
              <DropdownMenuItem
                onClick={() => onShowInChat((task.root?.id ?? task.messageId) as string)}
              >
                <Trans>Show in chat</Trans>
              </DropdownMenuItem>
            ) : null}
            {working && onStop && task.messageId ? (
              <DropdownMenuItem
                disabled={stopping}
                onClick={() => {
                  setStopping(true);
                  onStop(task).catch(() => setStopping(false));
                }}
              >
                <Trans>Stop task</Trans>
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        <button type="button" aria-label={t`Close panel`} onClick={onClose} className={iconButton}>
          <X aria-hidden size={19} strokeWidth={1.75} />
        </button>
      </header>
      <div className="flex flex-1 flex-col gap-4 px-1 pt-2 pb-6">
        <div data-testid="task-thread-brief" className="flex flex-col gap-1">
          <p className="text-body-sm text-faint-foreground">
            <Trans>Brief</Trans>
          </p>
          <p className="text-body text-muted-foreground wrap-anywhere" dir="auto">
            {task.block.task}
          </p>
        </div>
        {/* While it runs, the first reply's own time opens the conversation instead. */}
        {working && replyCount ? null : (
          <p className="pt-2 text-center text-label text-faint-foreground">
            {formatTimeSeparator(task.createdAt, locale, labels)}
          </p>
        )}
        {working ? (
          <>
            {replies}
            {checklist}
            {ask ?? (checklist ? null : <TypingDots />)}
          </>
        ) : (
          <>
            {checklist}
            {result}
            {replies}
          </>
        )}
        <div ref={endRef} />
      </div>
      <div className="sticky bottom-0 -mx-5 bg-background px-4 pt-2 pb-4">
        <ReplyBox
          testId="task-thread-reply"
          placeholder={owner?.removed ? t`This bot isn't in this chat anymore` : t`Add a reply`}
          voice={voice}
          attachFiles
          onSend={canReply && onReply ? (text, files) => onReply(task, text, files) : undefined}
        />
      </div>
    </section>
  );
}

/** "now", or minutes, hours or days in the reader's language: "4m", "2h", "3d". */
function relativeTime(at: string, now: Date, locale: string, justNow: string) {
  const minutes = Math.floor((now.getTime() - new Date(at).getTime()) / 60_000);
  if (minutes < 1) return justNow;
  const [value, unit] =
    minutes < 60
      ? [minutes, "minute"]
      : minutes < 1440
        ? [Math.floor(minutes / 60), "hour"]
        : [Math.floor(minutes / 1440), "day"];
  try {
    return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "narrow" }).format(
      value,
    );
  } catch {
    return `${value}${unit[0]}`;
  }
}

/** A task's state as one small mark: ink and gray, with colour only for a question or a failure. */
/** Who has the ball: a question first, then work to look at, work under way, and what is over. */
const stateOrder: Record<TaskThreadState, number> = {
  input: 0,
  review: 1,
  failed: 2,
  working: 3,
  stopped: 4,
  done: 5,
};

/** The one word a row that waits on the reader shows in place of its time. */
function NeedHint({ state }: { state: TaskThreadState }) {
  switch (state) {
    case "input":
      return <Trans>Reply</Trans>;
    case "failed":
      return <Trans>Failed</Trans>;
    default:
      return <Trans>Ready</Trans>;
  }
}

function TaskThreadList({
  tasks,
  onSelect,
  onClose,
  resolved,
  members,
  now: fixedNow,
}: PanelProps) {
  const { t, i18n } = useLingui();
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [botId, setBotId] = useState("");
  const [showFinished, setShowFinished] = useState(false);
  const now = useMemo(() => fixedNow ?? new Date(), [fixedNow]);
  const locale = i18n.locale || "en";
  const needle = query.trim().toLocaleLowerCase(locale);
  // Only bots that have tasks here are offered, in the chat's own order.
  const taskBots = (members ?? []).filter((member) =>
    tasks.some((task) => task.botId === member.id),
  );
  const several = taskBots.length > 1;
  const filterBy = several && taskBots.some((bot) => bot.id === botId) ? botId : "";
  const shown = tasks
    .filter(
      (task) =>
        (!filterBy || task.botId === filterBy) &&
        (!needle ||
          `${task.block.name}\n${task.block.task}`.toLocaleLowerCase(locale).includes(needle)),
    )
    .map((task) => ({ task, state: displayState(task, resolved) }))
    .sort((a, b) => stateOrder[a.state] - stateOrder[b.state]);
  // Three plain groups: what waits on the reader, what is running, and what is over, folded away.
  const needsYou = shown.filter(
    ({ state }) => state === "input" || state === "review" || state === "failed",
  );
  const running = shown.filter(({ state }) => state === "working");
  const finished = shown.filter(({ state }) => state === "done" || state === "stopped");
  const finishedOpen = showFinished || (Boolean(needle) && finished.length > 0);
  const canSearch = searching || tasks.length > 6;
  const row = ({ task, state }: (typeof shown)[number]) => {
    const bot = several ? taskBot(task, members) : undefined;
    const over = state === "done" || state === "stopped";
    const waits = state === "input" || state === "review" || state === "failed";
    return (
      <li key={task.agentId}>
        <button
          type="button"
          data-testid="task-thread-list-item"
          data-resolved={state === "done" ? "" : undefined}
          data-state={state}
          onClick={() => onSelect(task.agentId)}
          className="flex w-full cursor-pointer items-center gap-3 rounded-xl px-2.5 py-2.5 text-start outline-none transition-colors duration-150 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
        >
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-body-lg",
              over ? "text-muted-foreground" : "text-foreground",
            )}
            dir="auto"
          >
            {task.block.name}
          </span>
          {waits ? null : (
            <span className="sr-only">
              <StateLabel state={state} />
            </span>
          )}
          {bot ? (
            <span data-testid="task-thread-bot" className="shrink-0" title={bot.name}>
              <BotAvatar
                color={bot.color}
                avatarSet={bot.avatarSet}
                identity={bot.id}
                size={16}
                className={bot.removed ? "opacity-50 grayscale" : undefined}
              />
            </span>
          ) : null}
          {waits ? (
            <span
              className={cn(
                "shrink-0 text-body-sm",
                state === "input"
                  ? "text-warning"
                  : state === "failed"
                    ? "text-destructive"
                    : "text-muted-foreground",
              )}
            >
              <NeedHint state={state} />
            </span>
          ) : (
            <time
              dateTime={task.updatedAt}
              className="w-8 shrink-0 text-end text-body-sm text-faint-foreground tabular-nums"
            >
              {relativeTime(task.updatedAt, now, locale, t`now`)}
            </time>
          )}
        </button>
      </li>
    );
  };
  const heading = "px-2.5 pt-4 pb-1 text-body-sm text-faint-foreground first:pt-0";
  return (
    <section
      data-testid="task-threads-panel"
      aria-label={t`Tasks`}
      className="-mb-[17px] flex min-h-full flex-col"
    >
      <header className="sticky top-0 z-10 -mx-5 bg-background px-5 pt-3 pb-3 md:pt-2 md:pb-4">
        <div className="flex h-9 items-center gap-1">
          <h2 className="min-w-0 flex-1 truncate text-body-lg font-medium text-foreground">
            <Trans>Tasks</Trans>
          </h2>
          {several ? (
            <OptionSelect
              size="sm"
              aria-label={t`Show tasks from`}
              data-testid="task-bot-filter"
              className="me-1 w-auto"
              value={filterBy}
              options={[
                { value: "", label: t`All bots` },
                ...taskBots.map((bot) => ({ value: bot.id, label: bot.name || t`Removed bot` })),
              ]}
              onValueChange={setBotId}
            />
          ) : null}
          {canSearch ? (
            <button
              type="button"
              aria-label={t`Search tasks`}
              aria-expanded={searching}
              onClick={() => {
                setSearching(!searching);
                setQuery("");
              }}
              className={iconButton}
            >
              <Search aria-hidden size={18} strokeWidth={1.75} />
            </button>
          ) : null}
          <button
            type="button"
            aria-label={t`Close panel`}
            onClick={onClose}
            className={iconButton}
          >
            <X aria-hidden size={19} strokeWidth={1.75} />
          </button>
        </div>
        {searching ? (
          <input
            // biome-ignore lint/a11y/noAutofocus: the field opens because the reader asked to search.
            autoFocus
            type="search"
            value={query}
            aria-label={t`Search tasks`}
            placeholder={t`Search tasks`}
            onChange={(event) => setQuery(event.target.value)}
            className="mt-2 h-9 w-full rounded-full bg-muted px-4 text-body text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
          />
        ) : null}
      </header>
      <div className="-mx-2.5 flex flex-1 flex-col pb-6">
        {tasks.length === 0 ? (
          <div className="px-2.5 text-body">
            <p className="text-foreground">
              <Trans>Nothing running.</Trans>
            </p>
            <p className="mt-1 text-muted-foreground">
              <Trans>When a bot hands off longer work, it shows up here.</Trans>
            </p>
          </div>
        ) : shown.length === 0 ? (
          <p className="px-2.5 text-body text-muted-foreground">
            <Trans>No tasks match.</Trans>
          </p>
        ) : null}
        {needsYou.length > 0 ? (
          <>
            <h3 data-testid="task-group-needs-you" className={heading}>
              <Trans>Needs you</Trans>
            </h3>
            <ul>{needsYou.map(row)}</ul>
          </>
        ) : null}
        {running.length > 0 ? (
          <>
            <h3 data-testid="task-group-running" className={heading}>
              <Trans>In progress</Trans>
            </h3>
            <ul>{running.map(row)}</ul>
          </>
        ) : null}
        {needsYou.length === 0 && running.length === 0 && finished.length > 0 && !needle ? (
          <p className="px-2.5 text-body text-muted-foreground">
            <Trans>Nothing running right now.</Trans>
          </p>
        ) : null}
        {finished.length > 0 ? (
          <>
            <button
              type="button"
              data-testid="task-group-finished"
              aria-expanded={finishedOpen}
              onClick={() => setShowFinished(!finishedOpen)}
              className="mt-4 flex w-fit cursor-pointer items-center gap-1 rounded-lg px-2.5 py-1 text-body-sm text-faint-foreground outline-none transition-colors hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Plural value={finished.length} one="# finished" other="# finished" />
              <ChevronDown
                aria-hidden
                size={14}
                strokeWidth={1.75}
                className={cn(
                  "transition-transform motion-reduce:transition-none",
                  finishedOpen ? "" : "-rotate-90 rtl:rotate-90",
                )}
              />
            </button>
            {finishedOpen ? <ul>{finished.map(row)}</ul> : null}
          </>
        ) : null}
      </div>
    </section>
  );
}
