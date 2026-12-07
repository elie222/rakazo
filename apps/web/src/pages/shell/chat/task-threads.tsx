import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { ThreadMessage } from "@rakazo/contracts";
import { formatTimeSeparator, helperCardState } from "@rakazo/core";
import {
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
  MessageCircle,
  Search,
  X,
} from "lucide-react";
import type { ReactNode } from "react";
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState } from "react";

type HelperBlock = Extract<ThreadMessage["blocks"][number], { kind: "subagent" }>;

/** How a helper's run ended, or that it is still running. */
export type TaskRunState = "working" | "done" | "failed" | "stopped";
/** What the user sees: a finished task waits for review until they mark it done. */
export type TaskThreadState = "working" | "review" | "done" | "failed" | "stopped";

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
  if (task.run !== "done") return task.run;
  return resolved.has(task.agentId) ? "done" : "review";
}

function hasText(message: ThreadMessage) {
  return message.blocks.some((block) => block.kind === "text" && block.text.trim());
}

/**
 * Every helper in a chat, newest first. A running helper's live card and the saved message that
 * replaces it have different ids, so the agent id is what ties them together. A user message that
 * replies to a helper's card belongs to its thread, with the bot's next message as the answer.
 */
export function collectTaskThreads(messages: readonly ThreadMessage[]): TaskThread[] {
  const byAgent = new Map<string, TaskThread>();
  let lastUser: ThreadMessage | undefined;
  for (const message of messages) {
    if (message.role === "user") lastUser = message;
    for (const block of message.blocks) {
      if (block.kind !== "subagent") continue;
      const previous = byAgent.get(block.agentId);
      byAgent.delete(block.agentId);
      byAgent.set(block.agentId, {
        agentId: block.agentId,
        block,
        messageId: message.id.startsWith("subagent:")
          ? previous?.messageId
          : (previous?.messageId ?? message.id),
        botId: message.botId ?? previous?.botId,
        run: taskThreadState(block),
        root: previous ? previous.root : lastUser,
        replies: [],
        createdAt: previous?.createdAt ?? message.createdAt,
        cardAt: message.createdAt,
        updatedAt: message.createdAt,
      });
    }
  }
  const byMessage = new Map<string, TaskThread>();
  for (const task of byAgent.values()) if (task.messageId) byMessage.set(task.messageId, task);
  let waiting: TaskThread | undefined;
  for (const message of messages) {
    const parent = message.replyToMessageId ? byMessage.get(message.replyToMessageId) : undefined;
    if (message.role === "user") {
      waiting = parent;
      if (parent) parent.replies.push(message);
    } else if (waiting && message.role === "bot" && hasText(message)) {
      waiting.replies.push(message);
      waiting = undefined;
    }
  }
  for (const task of byAgent.values()) {
    const last = task.replies.at(-1);
    if (last && last.createdAt > task.updatedAt) task.updatedAt = last.createdAt;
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
        .replace(/^[\s#>*\-\d.]+/, "")
        .replace(/[*_`]/g, "")
        .trim(),
    )
    .filter(Boolean);
}

/** The current step: the latest progress while working, else the result's first line. */
export function taskStatusLine(block: HelperBlock): string {
  const lines = plainLines(helperCardState(block).body);
  const line = block.status === "running" ? lines.at(-1) : lines[0];
  return line ?? block.task;
}

export type TaskStep = { text: string; state: "done" | "current" };

/** A helper's progress lines as steps: the last one is under way while it runs. */
export function taskSteps(block: HelperBlock): TaskStep[] {
  const lines = plainLines(block.progress ?? "");
  const running = block.status === "running";
  return lines.map((text, index) => ({
    text,
    state: running && index === lines.length - 1 ? "current" : "done",
  }));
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
} | null>(null);

export function useTaskThreads() {
  return use(TaskThreadsContext);
}

function StateLabel({ state }: { state: TaskThreadState }) {
  switch (state) {
    case "working":
      return <Trans>Working</Trans>;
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
    run === "done" ? (threads?.resolved.has(block.agentId) ? "done" : "review") : run;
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
          "group/row flex w-max max-w-[calc(100vw-3rem)] cursor-pointer items-center gap-1.5 self-start rounded-md md:max-w-[36rem] ps-1 pe-1.5 text-start text-body text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring",
          state === "stopped" && "opacity-70",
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
            state === "stopped" && "text-muted-foreground",
          )}
          dir="auto"
        >
          {block.name}
        </span>
        <span className="shrink-0 whitespace-nowrap">
          <span aria-hidden="true">· </span>
          <span
            data-testid="task-thread-state"
            className={state === "failed" ? "text-destructive" : undefined}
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

/** The thread's steps: how many are done, and each one with its mark, folding to the current one. */
function Checklist({ steps, defaultOpen }: { steps: TaskStep[]; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const done = steps.filter((step) => step.state === "done").length;
  const current = steps.find((step) => step.state === "current");
  const shown = open ? steps : current ? [current] : [];
  return (
    <div
      data-testid="task-thread-steps"
      className="rounded-2xl border border-border px-4 pt-3 pb-3.5"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={cn(
          "flex w-full cursor-pointer items-center justify-between gap-3 text-start",
          "text-body-lg text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring",
          shown.length > 0 && "pb-2",
        )}
      >
        <Trans>
          {done} of {steps.length} steps done
        </Trans>
        {open ? (
          <ChevronDown aria-hidden size={16} strokeWidth={1.8} />
        ) : (
          <ChevronRight aria-hidden size={16} strokeWidth={1.8} />
        )}
      </button>
      <ol className="flex flex-col gap-2.5">
        {shown.map((step) => (
          <li key={step.text} className="flex items-start gap-2.5" dir="auto">
            <StepIcon state={step.state} />
            <span
              className={cn(
                "min-w-0 text-body-lg",
                step.state === "current" ? "font-medium text-foreground" : "text-muted-foreground",
              )}
            >
              {step.text}
            </span>
          </li>
        ))}
      </ol>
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

/** A rounded box with a send key, for a reply in a thread or a new task. */
function ReplyBox({
  placeholder,
  onSend,
  testId,
}: {
  placeholder: string;
  onSend?: (text: string) => Promise<unknown>;
  testId: string;
}) {
  const { t } = useLingui();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const disabled = !onSend;
  async function send() {
    const value = text.trim();
    if (!value || !onSend || sending) return;
    setSending(true);
    setFailed(false);
    try {
      await onSend(value);
      setText("");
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
      <div className="flex items-end gap-2 rounded-[22px] border border-border bg-background py-2 ps-4.5 pe-2 shadow-xs focus-within:border-ring">
        <textarea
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
          className="max-h-40 min-h-8 flex-1 resize-none bg-transparent py-1 text-body-lg text-foreground outline-none [field-sizing:content] placeholder:text-muted-foreground disabled:cursor-not-allowed"
        />
        <button
          type="submit"
          aria-label={t`Send`}
          disabled={disabled || sending || !text.trim()}
          className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:text-foreground disabled:cursor-default disabled:hover:text-muted-foreground"
        >
          <CornerDownLeft aria-hidden size={18} strokeWidth={1.8} />
        </button>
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
  onReply?: (task: TaskThread, text: string) => Promise<unknown>;
  onAddTask?: (text: string) => Promise<unknown>;
  onShowInChat?: (messageId: string) => void;
  now?: Date;
};

/** The side panel's task view: this chat's threads, or one thread as its own chat. */
export function TaskThreadsPanel(props: PanelProps) {
  const selected = props.tasks.find((task) => task.agentId === props.selectedId);
  if (selected) return <TaskThreadView key={selected.agentId} task={selected} {...props} />;
  return <TaskThreadList {...props} />;
}

const iconButton =
  "flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent";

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
  const checklist = steps.length ? <Checklist steps={steps} defaultOpen={working} /> : null;
  const result =
    task.run === "done" && body ? (
      <div className="flex flex-col gap-1.5">
        <p className="ps-1 text-body-sm text-muted-foreground">
          <Trans>Main channel</Trans>
          <span aria-hidden="true"> · </span>
          {new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(
            new Date(task.cardAt),
          )}
        </p>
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
    return (
      <div key={reply.id} className="flex flex-col gap-3">
        {reply.role === "user" && (!previous || gap > 5 * 60_000) ? (
          <p className="pt-2 text-center text-label text-muted-foreground">
            {formatTimeSeparator(reply.createdAt, locale, labels)}
          </p>
        ) : null}
        {reply.role === "user" ? (
          <UserBubble>{messageText(reply)}</UserBubble>
        ) : (
          <BotBubble>
            <ChatMarkdown>{messageText(reply)}</ChatMarkdown>
          </BotBubble>
        )}
      </div>
    );
  });
  return (
    <section
      data-testid="task-thread-detail"
      aria-label={task.block.name}
      className="-mb-[17px] flex min-h-full flex-col"
    >
      <header className="sticky top-0 z-10 -mx-5 flex items-start gap-1 border-b border-border bg-background px-2.5 pt-2.5 pb-2.5">
        <button
          type="button"
          aria-label={t`All tasks`}
          onClick={() => onSelect(null)}
          className={iconButton}
        >
          <ChevronLeft aria-hidden size={20} strokeWidth={1.8} />
        </button>
        <div className="min-w-0 flex-1 pt-0.5">
          <h2 className="line-clamp-2 text-body-lg leading-snug text-foreground" dir="auto">
            {task.block.name}
          </h2>
          <StatusLine state={state} step={taskStatusLine(task.block)} className="text-body" />
        </div>
        <button
          type="button"
          aria-label={t`Next task`}
          disabled={!next}
          onClick={() => next && onSelect(next.agentId)}
          className={iconButton}
        >
          <ChevronRight aria-hidden size={20} strokeWidth={1.8} />
        </button>
        <div className="flex shrink-0 items-center rounded-full bg-muted">
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={t`More`}
              render={<button type="button" className={cn(iconButton, "hover:bg-accent")} />}
            >
              <Ellipsis aria-hidden size={18} strokeWidth={1.8} />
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
            className={cn(iconButton, state === "done" && "text-success")}
          >
            <Check aria-hidden size={19} strokeWidth={2} />
          </button>
        </div>
        <button type="button" aria-label={t`Close panel`} onClick={onClose} className={iconButton}>
          <X aria-hidden size={19} strokeWidth={1.75} />
        </button>
      </header>
      <div className="flex flex-1 flex-col gap-3 pt-4 pb-6">
        <p className="text-body-lg text-foreground/90 wrap-anywhere" dir="auto">
          {task.block.task}
        </p>
        {task.root ? (
          <div className="flex flex-col items-end gap-1.5 pt-1">
            <UserBubble>{messageText(task.root)}</UserBubble>
            {onShowInChat ? (
              <button
                type="button"
                onClick={() => onShowInChat(task.root?.id as string)}
                className="cursor-pointer rounded-md px-1 text-body-sm text-foreground/80 hover:text-foreground"
              >
                <Trans>Show in main channel</Trans>
              </button>
            ) : null}
          </div>
        ) : null}
        {/* While it runs, the first reply's own time opens the conversation instead. */}
        {working && replyCount ? null : (
          <p className="pt-3 text-center text-label text-muted-foreground">
            {formatTimeSeparator(task.createdAt, locale, labels)}
          </p>
        )}
        {working ? (
          <>
            {replies}
            {checklist}
            <TypingDots />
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
          placeholder={t`Add a reply`}
          onSend={onReply && task.messageId ? (text) => onReply(task, text) : undefined}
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

function ListIcon({ state }: { state: TaskThreadState }) {
  const box = "mt-0.5 size-[22px] shrink-0";
  switch (state) {
    case "working":
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 22 22"
          className={cn(
            box,
            "text-muted-foreground motion-safe:animate-[spin_2.4s_linear_infinite]",
          )}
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
    case "review":
      return (
        <span aria-hidden="true" className={cn(box, "flex items-center justify-center")}>
          <span className="flex size-[19px] items-center justify-center rounded-full border-[1.8px] border-success text-success">
            <Check size={11} strokeWidth={3} />
          </span>
        </span>
      );
    case "done":
      return (
        <span aria-hidden="true" className={cn(box, "flex items-center justify-center")}>
          <span className="flex size-[19px] items-center justify-center rounded-full bg-muted-foreground text-background">
            <Check size={11} strokeWidth={3} />
          </span>
        </span>
      );
    case "failed":
      return <CircleAlert aria-hidden strokeWidth={1.8} className={cn(box, "text-destructive")} />;
    default:
      return (
        <CircleMinus aria-hidden strokeWidth={1.8} className={cn(box, "text-muted-foreground")} />
      );
  }
}

function TaskThreadList({
  tasks,
  onSelect,
  onClose,
  resolved,
  onAddTask,
  now: fixedNow,
}: PanelProps) {
  const { t, i18n } = useLingui();
  const [tab, setTab] = useState<"today" | "all">("today");
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const now = useMemo(() => fixedNow ?? new Date(), [fixedNow]);
  const locale = i18n.locale || "en";
  const needle = query.trim().toLocaleLowerCase(locale);
  const shown = tasks.filter(
    (task) =>
      (tab === "all" || sameDay(new Date(task.updatedAt), now)) &&
      (!needle ||
        `${task.block.name}\n${task.block.task}`.toLocaleLowerCase(locale).includes(needle)),
  );
  const tabClass = (active: boolean) =>
    cn(
      "cursor-pointer rounded-lg px-1.5 text-heading2 outline-none focus-visible:ring-2 focus-visible:ring-ring",
      active ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
    );
  return (
    <section
      data-testid="task-threads-panel"
      aria-label={t`Tasks`}
      className="-mb-[17px] flex min-h-full flex-col"
    >
      <header className="sticky top-0 z-10 -mx-5 bg-background px-4 pt-3 pb-2">
        <div className="flex items-center gap-2">
          <div role="tablist" aria-label={t`Tasks`} className="flex items-center gap-2">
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
            <Search aria-hidden size={19} strokeWidth={1.8} />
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
            className="mt-2 h-9 w-full rounded-full border border-border bg-background px-4 text-body text-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
          />
        ) : null}
      </header>
      <ul className="flex flex-1 flex-col gap-5 pt-3 pb-6">
        {shown.length === 0 ? (
          <li className="px-1 text-body text-muted-foreground">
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
          const lead = task.run === "done" ? taskResultLead(task.block) : "";
          const leadLines = plainLines(lead);
          return (
            <li key={task.agentId} className="relative">
              {leadLines.length ? (
                <span
                  aria-hidden="true"
                  className="absolute start-[10px] top-8 bottom-12 w-4 rounded-es-[10px] border-s-[1.5px] border-b-[1.5px] border-border"
                />
              ) : null}
              <button
                type="button"
                data-testid="task-thread-list-item"
                onClick={() => onSelect(task.agentId)}
                className="grid w-full cursor-pointer grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 rounded-lg text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ListIcon state={state} />
                <span
                  className="line-clamp-2 text-heading3 font-normal leading-snug text-foreground"
                  dir="auto"
                >
                  {task.block.name}
                </span>
                <time
                  dateTime={task.updatedAt}
                  className="pt-0.5 text-body text-muted-foreground tabular-nums"
                >
                  {relativeTime(task.updatedAt, now, locale, t`now`)}
                </time>
                <StatusLine
                  state={state}
                  step={taskStatusLine(task.block)}
                  className="col-span-2 col-start-2 pt-1 text-body-lg"
                />
              </button>
              {leadLines.length ? (
                <button
                  type="button"
                  tabIndex={-1}
                  onClick={() => onSelect(task.agentId)}
                  className="ms-[34px] mt-3 flex w-[15rem] max-w-[calc(100%-34px)] cursor-pointer flex-col gap-1 rounded-xl border border-border bg-muted/50 px-3.5 py-3 text-start hover:bg-muted"
                >
                  <span className="line-clamp-2 text-body font-medium text-foreground" dir="auto">
                    {leadLines[0]}
                  </span>
                  <span className="line-clamp-2 text-body-sm text-muted-foreground" dir="auto">
                    {plainLines(helperCardState(task.block).body).slice(1).join(" ") ||
                      task.block.task}
                  </span>
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {onAddTask ? (
        <div className="sticky bottom-0 -mx-5 bg-background px-4 pt-2 pb-4">
          <ReplyBox testId="task-add" placeholder={t`Add a task…`} onSend={onAddTask} />
        </div>
      ) : null}
    </section>
  );
}
