import { Plural, Trans } from "@lingui/react/macro";
import type { HelperBlock, TaskThread, TaskThreadState } from "@rakazo/core";
import { taskDisplayState, taskThreadState } from "@rakazo/core";
import { cn } from "@rakazo/ui-web/lib/utils";
import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";
import { useTaskThreads } from "./task-model";
import { StateLabel, stateTone } from "./task-parts";

/** The task's latest state, whichever of its cards this line sits on. */
function rowState(block: HelperBlock, threads: ReturnType<typeof useTaskThreads>): TaskThreadState {
  const task = threads?.tasks?.get(block.agentId);
  return taskDisplayState(
    task ?? { agentId: block.agentId, run: taskThreadState(block) },
    new Set(threads?.resolved),
  );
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
  if (threads && (threads.tasks?.get(block.agentId)?.run ?? taskThreadState(block)) === "stopped")
    return null;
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
          data-state={state}
          className={cn("shrink-0 whitespace-nowrap text-faint-foreground", stateTone(state))}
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

/** "3 tasks", then "1 needs you": what the line holds, and the one thing about it that matters. */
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
        data-waiting={waiting}
        className={cn("inline-flex min-w-0 items-center text-faint-foreground", tone)}
      >
        <span className="ms-2 min-w-0 truncate">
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
