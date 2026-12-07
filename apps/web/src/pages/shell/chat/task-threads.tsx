import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { GroupMember, ThreadMessage } from "@rakazo/contracts";
import { formatTimeSeparator, helperCardState, mentionedGroupBotIds } from "@rakazo/core";
import {
  BotAvatar,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@rakazo/ui-web";
import { cn } from "@rakazo/ui-web/lib/utils";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleMinus,
  CornerDownLeft,
  Ellipsis,
  FileText,
  ImageIcon,
  MessageCircle,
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

const stateTone: Record<TaskThreadState, string> = {
  working: "text-status-working",
  input: "text-warning",
  review: "text-success",
  done: "text-muted-foreground",
  failed: "text-destructive",
  stopped: "text-muted-foreground",
};

/** The state word in its colour, then the current step, on one line. */
function StatusLine({
  state,
  step,
  className,
}: {
  state: TaskThreadState;
  step: string;
  className?: string;
}) {
  return (
    <span
      data-testid="task-thread-status"
      className={cn("block truncate text-muted-foreground", className)}
      dir="auto"
    >
      <span data-testid="task-thread-state" className={stateTone[state]}>
        <StateLabel state={state} />
      </span>
      {state === "stopped" || state === "failed" ? null : (
        <>
          <span aria-hidden="true"> · </span>
          {step}
        </>
      )}
    </span>
  );
}

/** Whose task it is, in a chat with several bots: the bot's face and name, quietly. */
function BotMark({ bot, className }: { bot: TaskBot; className?: string }) {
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
        size={16}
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

/**
 * A helper in the chat: a thin line off the message above, the thread's title and state, then the
 * result's opening as the thread's reply. A stopped or resolved thread keeps only the line.
 */
export function TaskThreadRow({ block }: { block: HelperBlock }) {
  const threads = useTaskThreads();
  const run = taskThreadState(block);
  const state: TaskThreadState =
    run === "done"
      ? threads?.resolved.has(block.agentId)
        ? "done"
        : "review"
      : run === "working" && threads?.needsInput?.has(block.agentId)
        ? "input"
        : run;
  const quiet = state === "stopped" || state === "done";
  const selected = threads?.selectedId === block.agentId;
  const lead = state === "review" ? taskResultLead(block) : "";
  return (
    <div data-testid="task-thread" className="flex min-w-0 flex-col gap-1">
      <button
        type="button"
        data-testid="task-thread-row"
        aria-pressed={selected}
        onClick={() => threads?.open(block.agentId)}
        className={cn(
          "group/row flex w-max max-w-[calc(100vw-3rem)] cursor-pointer items-center gap-1.5 self-start rounded-md ps-1 pe-1.5 text-start text-body text-muted-foreground outline-none transition-opacity duration-200 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none md:max-w-[36rem]",
          quiet && "opacity-70 hover:opacity-100",
        )}
      >
        <span
          aria-hidden="true"
          className="mt-2.5 h-3 w-2.5 shrink-0 self-start rounded-ss-[7px] border-s-[1.5px] border-t-[1.5px] border-faint-foreground/60"
        />
        <MessageCircle aria-hidden size={17} strokeWidth={1.7} className="shrink-0" />
        <span
          className={cn(
            "min-w-0 truncate text-foreground/90 group-hover/row:text-foreground",
            selected && "text-foreground",
            quiet && "text-muted-foreground",
          )}
          dir="auto"
        >
          {block.name}
        </span>
        <span className="shrink-0 whitespace-nowrap">
          <span aria-hidden="true">· </span>
          <span
            data-testid="task-thread-state"
            className={
              state === "failed"
                ? "text-destructive"
                : state === "input"
                  ? "text-warning"
                  : undefined
            }
          >
            <StateLabel state={state} />
          </span>
        </span>
      </button>
      {lead ? (
        <BotBubble className="max-w-full">
          <ChatMarkdown>{lead}</ChatMarkdown>
        </BotBubble>
      ) : null}
    </div>
  );
}

/** Spinning arcs and dots, still when the reader asks for less motion. */
function StepIcon({ state }: { state: "done" | "current" | "next" }) {
  if (state === "done")
    return (
      <span
        aria-hidden="true"
        className="mt-[3px] flex size-[17px] shrink-0 items-center justify-center rounded-full bg-muted-foreground text-background"
      >
        <Check size={11} strokeWidth={3} />
      </span>
    );
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 18 18"
      className={cn(
        "mt-[3px] size-[17px] shrink-0 text-muted-foreground",
        state === "current" && "motion-safe:animate-spin text-foreground",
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
    <li className={cn("flex items-start gap-2.5", className)} dir="auto">
      <StepIcon state={step.state} />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span
          className={cn(
            "text-body-lg leading-snug",
            step.state === "current" ? "font-medium text-foreground" : "text-muted-foreground",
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
    <div data-testid="task-thread-steps" className="rounded-2xl bg-muted/50 px-4 pt-3 pb-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full cursor-pointer items-center justify-between gap-3 text-start text-body-lg text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Trans>
          {done} of {steps.length} steps done
        </Trans>
        <ChevronDown
          aria-hidden
          size={16}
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
        <ol className="flex min-h-0 flex-col gap-2.5 overflow-hidden">
          {rest.map((step, index) => (
            <StepRow
              key={`${index}:${step.text}`}
              step={step}
              className={index === 0 ? "pt-2.5" : undefined}
            />
          ))}
        </ol>
      </div>
      {current ? (
        <ol className="pt-2.5">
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
  onAddTask?: (text: string, files: File[]) => Promise<unknown>;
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
        <ImageIcon aria-hidden size={20} strokeWidth={1.6} />
      )}
    </span>
  );
}

/** What a task made, as small tiles: pictures show themselves, files and pages their kind. */
function OutputTiles({
  outputs,
  target,
  className,
}: {
  outputs: readonly TaskOutput[];
  target?: ArtifactTarget;
  className?: string;
}) {
  const shown = outputs.slice(0, 3);
  const more = outputs.length - shown.length;
  return (
    <ul data-testid="task-thread-outputs" className={cn("flex flex-wrap gap-2", className)}>
      {shown.map((output, index) => {
        const label = output.kind === "page" ? output.title : output.name;
        return (
          <li
            key={`${index}:${label}`}
            title={label}
            className="flex w-[7.5rem] flex-col overflow-hidden rounded-2xl bg-muted/50"
          >
            <span className="flex h-16 items-center justify-center overflow-hidden bg-muted text-faint-foreground">
              {output.kind === "image" && target ? (
                <ImageThumb target={target} output={output} />
              ) : output.kind === "image" ? (
                <ImageIcon aria-hidden size={20} strokeWidth={1.6} />
              ) : output.kind === "page" ? (
                <NotebookText aria-hidden size={20} strokeWidth={1.6} />
              ) : (
                <FileText aria-hidden size={20} strokeWidth={1.6} />
              )}
            </span>
            <span className="truncate px-2.5 py-1.5 text-body-sm text-foreground" dir="auto">
              {label}
            </span>
          </li>
        );
      })}
      {more > 0 ? (
        <li className="flex h-[5.25rem] items-center px-1 text-body-sm text-muted-foreground">
          +{more}
        </li>
      ) : null}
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
  tasks,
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
  const index = tasks.indexOf(task);
  const next = tasks[index + 1];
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
        className="flex items-center gap-3 rounded-2xl bg-warning/10 px-4 py-3 text-body text-foreground"
      >
        <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-warning" />
        <span className="min-w-0 flex-1" dir="auto">
          <Trans>Waiting for your answer in the chat.</Trans>
        </span>
        {onShowInChat ? (
          <button
            type="button"
            onClick={() => task.ask && onShowInChat(task.ask.id)}
            className="shrink-0 cursor-pointer rounded-full px-2 py-0.5 font-medium text-foreground outline-none hover:bg-warning/15 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Trans>Answer</Trans>
          </button>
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
      <header className="sticky top-0 z-10 -mx-5 flex items-start gap-0.5 bg-background/95 px-2.5 pt-2.5 pb-2 backdrop-blur-sm">
        <button
          type="button"
          aria-label={t`All tasks`}
          onClick={() => onSelect(null)}
          className={iconButton}
        >
          <ChevronLeft aria-hidden size={20} strokeWidth={1.75} />
        </button>
        <div className="min-w-0 flex-1 ps-0.5 pt-1">
          <h2
            className="line-clamp-2 text-body-lg font-medium leading-snug text-foreground"
            dir="auto"
          >
            {task.block.name}
          </h2>
          <span className="flex min-w-0 items-center gap-1.5 pt-0.5 text-body">
            {owner ? (
              <>
                <BotMark bot={owner} className="shrink-0 text-muted-foreground" />
                <span aria-hidden="true" className="text-faint-foreground">
                  ·
                </span>
              </>
            ) : null}
            <StatusLine state={state} step={taskStatusLine(task.block)} className="min-w-0" />
          </span>
        </div>
        <button
          type="button"
          aria-label={t`Next task`}
          disabled={!next}
          onClick={() => next && onSelect(next.agentId)}
          className={iconButton}
        >
          <ChevronRight aria-hidden size={20} strokeWidth={1.75} />
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={t`More`}
            render={<button type="button" className={iconButton} />}
          >
            <Ellipsis aria-hidden size={18} strokeWidth={1.75} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-auto min-w-44">
            {onShowInChat && (task.root?.id ?? task.messageId) ? (
              <DropdownMenuItem
                onClick={() => onShowInChat((task.root?.id ?? task.messageId) as string)}
              >
                <Trans>Show in main channel</Trans>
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
        <button
          type="button"
          data-testid="task-thread-resolve"
          aria-label={state === "done" ? t`Reopen` : t`Mark as done`}
          aria-pressed={state === "done"}
          disabled={task.run !== "done"}
          onClick={() => onToggleResolved(task.agentId)}
          className={cn(iconButton, state === "done" && "text-success hover:text-success")}
        >
          <Check aria-hidden size={19} strokeWidth={2} />
        </button>
        <button type="button" aria-label={t`Close panel`} onClick={onClose} className={iconButton}>
          <X aria-hidden size={19} strokeWidth={1.75} />
        </button>
      </header>
      <div className="flex flex-1 flex-col gap-4 px-1 pt-5 pb-6">
        <p className="text-body-lg text-muted-foreground wrap-anywhere" dir="auto">
          {task.block.task}
        </p>
        {task.root ? (
          <div className="flex flex-col items-end gap-1">
            <UserBubble>{messageText(task.root)}</UserBubble>
            {onShowInChat ? (
              <button
                type="button"
                onClick={() => onShowInChat(task.root?.id as string)}
                className="cursor-pointer rounded-md px-1 text-body-sm text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Trans>Show in main channel</Trans>
              </button>
            ) : null}
          </div>
        ) : null}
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
            {ask ?? <TypingDots />}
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

function sameDay(a: Date, b: Date) {
  return a.toDateString() === b.toDateString();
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

function ListIcon({ state, small }: { state: TaskThreadState; small?: boolean }) {
  const box = cn("shrink-0", small ? "size-[18px]" : "mt-px size-[22px]");
  const ring = small ? "size-[15px]" : "size-[19px]";
  const check = small ? 9 : 11;
  switch (state) {
    case "working":
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 22 22"
          className={cn(box, "text-status-working motion-safe:animate-[spin_2.4s_linear_infinite]")}
        >
          <circle
            cx="11"
            cy="11"
            r="9"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray="0.1 4.6"
          />
        </svg>
      );
    case "input":
      return (
        <span aria-hidden="true" className={cn(box, "flex items-center justify-center")}>
          <span
            className={cn(
              ring,
              "flex items-center justify-center rounded-full border-[1.8px] border-warning",
            )}
          >
            <span className="size-[7px] rounded-full bg-warning" />
          </span>
        </span>
      );
    case "review":
      return (
        <span aria-hidden="true" className={cn(box, "flex items-center justify-center")}>
          <span
            className={cn(
              ring,
              "flex items-center justify-center rounded-full border-[1.8px] border-success text-success",
            )}
          >
            <Check size={check} strokeWidth={3} />
          </span>
        </span>
      );
    case "done":
      return (
        <span aria-hidden="true" className={cn(box, "flex items-center justify-center")}>
          <span
            className={cn(
              ring,
              "flex items-center justify-center rounded-full bg-faint-foreground text-background",
            )}
          >
            <Check size={check} strokeWidth={3} />
          </span>
        </span>
      );
    case "failed":
      return <CircleAlert aria-hidden strokeWidth={1.8} className={cn(box, "text-destructive")} />;
    default:
      return (
        <CircleMinus aria-hidden strokeWidth={1.8} className={cn(box, "text-faint-foreground")} />
      );
  }
}

/** Bots to filter by: shown only when more than one bot has tasks here. */
function BotFilter({
  bots,
  value,
  onChange,
}: {
  bots: readonly TaskBot[];
  value: string | null;
  onChange: (botId: string | null) => void;
}) {
  const { t } = useLingui();
  const chip = (active: boolean) =>
    cn(
      "flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 text-body outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
      active ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
    );
  return (
    <fieldset
      aria-label={t`Show tasks from`}
      data-testid="task-bot-filter"
      className="-mx-1 m-0 flex min-w-0 gap-1 overflow-x-auto border-0 px-1 pt-2 pb-0 [scrollbar-width:none]"
    >
      <button
        type="button"
        aria-pressed={value === null}
        onClick={() => onChange(null)}
        className={chip(value === null)}
      >
        <Trans>All bots</Trans>
      </button>
      {bots.map((bot) => (
        <button
          key={bot.id}
          type="button"
          aria-pressed={value === bot.id}
          onClick={() => onChange(value === bot.id ? null : bot.id)}
          className={chip(value === bot.id)}
        >
          <BotMark bot={bot} />
        </button>
      ))}
    </fieldset>
  );
}

function TaskThreadList({
  tasks,
  onSelect,
  onClose,
  resolved,
  onAddTask,
  voice,
  artifactTarget,
  members,
  now: fixedNow,
}: PanelProps) {
  const { t, i18n } = useLingui();
  const [tab, setTab] = useState<"today" | "all">("today");
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [botId, setBotId] = useState<string | null>(null);
  const now = useMemo(() => fixedNow ?? new Date(), [fixedNow]);
  const locale = i18n.locale || "en";
  const needle = query.trim().toLocaleLowerCase(locale);
  // Only bots that have tasks here get a chip, in the chat's own order.
  const taskBots = (members ?? []).filter((member) =>
    tasks.some((task) => task.botId === member.id),
  );
  const filterBy = taskBots.length > 1 && taskBots.some((bot) => bot.id === botId) ? botId : null;
  const shown = tasks.filter(
    (task) =>
      (tab === "all" || sameDay(new Date(task.updatedAt), now)) &&
      (!filterBy || task.botId === filterBy) &&
      (!needle ||
        `${task.block.name}\n${task.block.task}`.toLocaleLowerCase(locale).includes(needle)),
  );
  const tabClass = (active: boolean) =>
    cn(
      "cursor-pointer rounded-lg px-1.5 text-heading3 outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
      active ? "text-foreground" : "text-faint-foreground hover:text-muted-foreground",
    );
  return (
    <section
      data-testid="task-threads-panel"
      aria-label={t`Tasks`}
      className="-mb-[17px] flex min-h-full flex-col"
    >
      <header className="sticky top-0 z-10 -mx-5 bg-background/95 px-4 pt-3 pb-2 backdrop-blur-sm">
        <div className="flex items-center gap-1">
          <div role="tablist" aria-label={t`Tasks`} className="flex items-center gap-1">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "today"}
              onClick={() => setTab("today")}
              className={tabClass(tab === "today")}
            >
              <Trans>Today</Trans>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "all"}
              onClick={() => setTab("all")}
              className={tabClass(tab === "all")}
            >
              <Trans>All</Trans>
            </button>
          </div>
          <button
            type="button"
            aria-label={t`Search tasks`}
            aria-expanded={searching}
            onClick={() => {
              setSearching(!searching);
              setQuery("");
            }}
            className={cn(iconButton, "ms-auto")}
          >
            <Search aria-hidden size={18} strokeWidth={1.75} />
          </button>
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
        {taskBots.length > 1 ? (
          <BotFilter bots={taskBots} value={filterBy} onChange={setBotId} />
        ) : null}
      </header>
      <ul className="flex flex-1 flex-col gap-6 px-1 pt-4 pb-6">
        {shown.length === 0 ? (
          <li className="text-body text-muted-foreground">
            {tasks.length === 0 ? (
              <Trans>Work this bot hands to a helper shows up here.</Trans>
            ) : needle ? (
              <Trans>No tasks match.</Trans>
            ) : (
              <Trans>Nothing ran today.</Trans>
            )}
          </li>
        ) : null}
        {shown.map((task) => {
          const state = displayState(task, resolved);
          const bot = taskBot(task, members);
          const when = (
            <time
              dateTime={task.updatedAt}
              className="text-body-sm text-faint-foreground tabular-nums"
            >
              {relativeTime(task.updatedAt, now, locale, t`now`)}
            </time>
          );
          // A task marked done folds to one quiet line.
          if (state === "done")
            return (
              <li key={task.agentId} className="-my-2">
                <button
                  type="button"
                  data-testid="task-thread-list-item"
                  data-resolved=""
                  onClick={() => onSelect(task.agentId)}
                  className="flex w-full cursor-pointer items-center gap-3 rounded-lg py-1 text-start outline-none transition-opacity duration-150 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                >
                  <span className="flex w-[22px] shrink-0 justify-center">
                    <ListIcon state={state} small />
                  </span>
                  <span
                    className="min-w-0 flex-1 truncate text-body text-muted-foreground"
                    dir="auto"
                  >
                    {task.block.name}
                  </span>
                  {when}
                </button>
              </li>
            );
          const lead = task.run === "done" ? taskResultLead(task.block) : "";
          const leadLines = plainLines(lead);
          const attached = leadLines.length > 0 || task.outputs.length > 0;
          return (
            <li key={task.agentId} className="grid grid-cols-[22px_minmax(0,1fr)] gap-x-3">
              <span className="row-span-1 flex flex-col items-center">
                <ListIcon state={state} />
                {attached ? (
                  <span aria-hidden="true" className="mt-1.5 w-[1.5px] flex-1 bg-border" />
                ) : null}
              </span>
              <button
                type="button"
                data-testid="task-thread-list-item"
                onClick={() => onSelect(task.agentId)}
                className="flex min-w-0 cursor-pointer flex-col gap-1 rounded-lg text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="flex items-baseline gap-3">
                  <span
                    className="line-clamp-2 min-w-0 flex-1 text-body-lg font-medium leading-snug text-foreground"
                    dir="auto"
                  >
                    {task.block.name}
                  </span>
                  {when}
                </span>
                <span className="flex min-w-0 items-center gap-1.5 text-body">
                  {bot ? (
                    <>
                      <BotMark bot={bot} className="shrink-0 text-muted-foreground" />
                      <span aria-hidden="true" className="text-faint-foreground">
                        ·
                      </span>
                    </>
                  ) : null}
                  <StatusLine state={state} step={taskStatusLine(task.block)} className="min-w-0" />
                </span>
              </button>
              {attached ? (
                <>
                  <span aria-hidden="true">
                    <span className="-me-2 ms-[10.25px] block h-10 rounded-es-[10px] border-s-[1.5px] border-b-[1.5px] border-border" />
                  </span>
                  <div className="flex min-w-0 flex-col gap-2 pt-3">
                    {leadLines.length ? (
                      <button
                        type="button"
                        tabIndex={-1}
                        onClick={() => onSelect(task.agentId)}
                        className="flex w-full max-w-[17rem] cursor-pointer flex-col gap-0.5 rounded-2xl bg-muted/60 px-3.5 py-2.5 text-start transition-colors duration-150 hover:bg-muted motion-reduce:transition-none"
                      >
                        <span
                          className="line-clamp-2 text-body font-medium text-foreground"
                          dir="auto"
                        >
                          {leadLines[0]}
                        </span>
                        <span
                          className="line-clamp-2 text-body-sm text-muted-foreground"
                          dir="auto"
                        >
                          {plainLines(helperCardState(task.block).body).slice(1).join(" ") ||
                            task.block.task}
                        </span>
                      </button>
                    ) : null}
                    {task.outputs.length ? (
                      <OutputTiles outputs={task.outputs} target={artifactTarget} />
                    ) : null}
                  </div>
                </>
              ) : null}
            </li>
          );
        })}
      </ul>
      {onAddTask ? (
        <div className="sticky bottom-0 -mx-5 bg-background px-4 pt-2 pb-4">
          <ReplyBox
            testId="task-add"
            placeholder={t`Add a task…`}
            voice={voice}
            attachFiles
            onSend={onAddTask}
          />
        </div>
      ) : null}
    </section>
  );
}
