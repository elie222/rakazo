import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { ThreadMessage } from "@rakazo/contracts";
import { helperCardState } from "@rakazo/core";
import { Button } from "@rakazo/ui-web/components/ui/button";
import { cn } from "@rakazo/ui-web/lib/utils";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { createContext, use, useState } from "react";

type HelperBlock = Extract<ThreadMessage["blocks"][number], { kind: "subagent" }>;

export type TaskThreadState = "working" | "done" | "failed" | "stopped";

/** One background helper as the chat shows it: the latest card for its agent id. */
export type TaskThread = {
  agentId: string;
  block: HelperBlock;
  /** The saved message holding the card; absent while only the turn's live card exists. */
  messageId?: string;
  botId?: string;
  state: TaskThreadState;
};

export function taskThreadState(block: HelperBlock): TaskThreadState {
  if (block.status === "running") return "working";
  const { stopped, failed } = helperCardState(block);
  return stopped ? "stopped" : failed ? "failed" : "done";
}

/**
 * Every helper in a chat, newest first. A running helper's live card and the saved message that
 * replaces it have different ids, so the agent id is what ties them together.
 */
export function collectTaskThreads(messages: readonly ThreadMessage[]): TaskThread[] {
  const byAgent = new Map<string, TaskThread>();
  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.kind !== "subagent") continue;
      byAgent.delete(block.agentId);
      byAgent.set(block.agentId, {
        agentId: block.agentId,
        block,
        messageId: message.id.startsWith("subagent:") ? undefined : message.id,
        botId: message.botId,
        state: taskThreadState(block),
      });
    }
  }
  return [...byAgent.values()].reverse();
}

/** The one line a row shows: the latest progress while working, else the result's first line. */
export function taskStatusLine(block: HelperBlock): string {
  const { body } = helperCardState(block);
  const lines = body
    .split("\n")
    .map((line) =>
      line
        .replace(/^[\s#>*\-\d.]+/, "")
        .replace(/[*_`]/g, "")
        .trim(),
    )
    .filter(Boolean);
  const line = block.status === "running" ? lines.at(-1) : lines[0];
  return line ?? block.task;
}

/**
 * Present while the chat shows helpers as task threads: a row in the transcript that opens the
 * helper in the side panel. Without it the helper card folds open in place, as before.
 */
export const TaskThreadsContext = createContext<{
  selectedId: string | null;
  open: (agentId: string) => void;
} | null>(null);

export function useTaskThreads() {
  return use(TaskThreadsContext);
}

function StateLabel({ state }: { state: TaskThreadState }) {
  switch (state) {
    case "working":
      return <Trans>Working</Trans>;
    case "stopped":
      return <Trans>Stopped</Trans>;
    case "failed":
      return <Trans>Failed</Trans>;
    default:
      return <Trans>Done</Trans>;
  }
}

const pillTone: Record<TaskThreadState, string> = {
  working: "bg-status-working/15 text-status-working",
  done: "bg-success/15 text-success",
  failed: "bg-destructive/15 text-destructive",
  stopped: "bg-muted-foreground/15 text-muted-foreground",
};

const dotTone: Record<TaskThreadState, string> = {
  working: "bg-status-working motion-safe:animate-[rkPulse_1.2s_ease-in-out_infinite]",
  done: "bg-success",
  failed: "bg-destructive",
  stopped: "bg-faint-foreground",
};

export function TaskStatePill({
  state,
  className,
}: {
  state: TaskThreadState;
  className?: string;
}) {
  return (
    <span
      data-testid="task-thread-state"
      className={cn("shrink-0 rounded-full px-[9px] py-0.5 text-label", pillTone[state], className)}
    >
      <StateLabel state={state} />
    </span>
  );
}

/** A helper as one line in the chat: name, live status and state, opening its task panel. */
export function TaskThreadRow({ block }: { block: HelperBlock }) {
  const threads = useTaskThreads();
  const state = taskThreadState(block);
  const selected = threads?.selectedId === block.agentId;
  return (
    <button
      type="button"
      data-testid="task-thread-row"
      aria-pressed={selected}
      onClick={() => threads?.open(block.agentId)}
      className={cn(
        "@container flex w-[420px] max-w-full cursor-pointer items-center gap-3 rounded-[14px] border border-border bg-muted px-3.5 py-2.5 text-start outline-none transition-colors duration-150 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
        selected && "ring-2 ring-status-working",
      )}
    >
      <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", dotTone[state])} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-body font-medium text-foreground" dir="auto">
          {block.name}
        </span>
        <span
          data-testid="task-thread-status"
          className="block truncate text-body-sm text-muted-foreground"
          dir="auto"
        >
          {taskStatusLine(block)}
        </span>
      </span>
      {/* A narrow row keeps its width for the name and status; the dot still shows the state. */}
      <TaskStatePill state={state} className="@max-xs:sr-only" />
      <ChevronRight
        aria-hidden
        size={14}
        strokeWidth={1.8}
        className="shrink-0 text-muted-foreground"
      />
    </button>
  );
}

const GROUPS: TaskThreadState[] = ["working", "done", "stopped", "failed"];

/** The side panel's task view: this chat's helpers by state, or one helper's brief and result. */
export function TaskThreadsPanel({
  tasks,
  selectedId,
  onSelect,
  onStop,
}: {
  tasks: readonly TaskThread[];
  selectedId: string | null;
  onSelect: (agentId: string | null) => void;
  onStop?: (task: TaskThread) => Promise<unknown>;
}) {
  const { t } = useLingui();
  const selected = tasks.find((task) => task.agentId === selectedId);
  if (selected)
    return <TaskThreadDetail task={selected} onBack={() => onSelect(null)} onStop={onStop} />;
  return (
    <section
      data-testid="task-threads-panel"
      aria-label={t`Tasks`}
      className="flex flex-col gap-1 pb-4"
    >
      <h2 className="px-1 pb-2 text-heading3 font-semibold text-foreground">
        <Trans>Tasks</Trans>
      </h2>
      {tasks.length === 0 ? (
        <p className="px-1 text-body text-muted-foreground">
          <Trans>Work this bot hands to a helper shows up here.</Trans>
        </p>
      ) : null}
      {GROUPS.map((state) => {
        const group = tasks.filter((task) => task.state === state);
        if (!group.length) return null;
        return (
          <div key={state} className="flex flex-col gap-0.5">
            <h3 className="px-1 pt-3 pb-1 text-label text-faint-foreground">
              <StateLabel state={state} />
            </h3>
            {group.map((task) => (
              <button
                key={task.agentId}
                type="button"
                data-testid="task-thread-list-item"
                onClick={() => onSelect(task.agentId)}
                className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-2 text-start hover:bg-accent"
              >
                <span
                  aria-hidden="true"
                  className={cn("size-2 shrink-0 rounded-full", dotTone[task.state])}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body font-medium text-foreground" dir="auto">
                    {task.block.name}
                  </span>
                  <span className="block truncate text-body-sm text-muted-foreground" dir="auto">
                    {taskStatusLine(task.block)}
                  </span>
                </span>
              </button>
            ))}
          </div>
        );
      })}
    </section>
  );
}

function TaskThreadDetail({
  task,
  onBack,
  onStop,
}: {
  task: TaskThread;
  onBack: () => void;
  onStop?: (task: TaskThread) => Promise<unknown>;
}) {
  const { t } = useLingui();
  const [stopping, setStopping] = useState(false);
  const { body } = helperCardState(task.block);
  const running = task.state === "working";
  return (
    <section
      data-testid="task-thread-detail"
      aria-label={task.block.name}
      className="flex flex-col gap-5 pb-4"
    >
      <div className="flex flex-col gap-2">
        <button
          type="button"
          onClick={onBack}
          className="-ms-1 flex w-fit cursor-pointer items-center gap-0.5 rounded-md text-body-sm text-muted-foreground hover:text-foreground"
        >
          <ChevronLeft aria-hidden size={14} strokeWidth={1.8} />
          <Trans>All tasks</Trans>
        </button>
        <div className="flex items-start gap-2.5">
          <h2 className="min-w-0 flex-1 text-heading3 font-semibold text-foreground" dir="auto">
            {task.block.name}
          </h2>
          <TaskStatePill state={task.state} />
        </div>
      </div>
      <div>
        <h3 className="pb-1.5 text-label text-faint-foreground">
          <Trans>Asked</Trans>
        </h3>
        <p
          className="rounded-xl bg-muted px-3 py-2.5 text-body text-muted-foreground wrap-anywhere"
          dir="auto"
        >
          {task.block.task}
        </p>
      </div>
      {body ? (
        <div>
          <h3 className="pb-1.5 text-label text-faint-foreground">
            {running ? <Trans>Progress</Trans> : <Trans>Result</Trans>}
          </h3>
          <div
            data-testid="task-thread-body"
            className="text-body-lg leading-[1.5] text-foreground"
          >
            <ChatMarkdown streaming={running}>{body}</ChatMarkdown>
          </div>
        </div>
      ) : null}
      {running && onStop && task.messageId ? (
        <Button
          variant="outline"
          size="sm"
          className="w-fit"
          aria-label={t`Stop ${task.block.name}`}
          disabled={stopping}
          onClick={() => {
            setStopping(true);
            onStop(task).catch(() => setStopping(false));
          }}
        >
          <Trans>Stop</Trans>
        </Button>
      ) : null}
    </section>
  );
}
