import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { useNow } from "@rakazo/chat-ui/hooks";
import type { TaskThread, TaskThreadState } from "@rakazo/core";
import { taskDisplayState } from "@rakazo/core";
import { OptionSelect, SectionHeading } from "@rakazo/ui-web";
import { cn } from "@rakazo/ui-web/lib/utils";
import { ChevronDown, Search, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { ArtifactTarget } from "../../../../lib/pages/artifact-open";
import type { TaskBot } from "./task-model";
import { BotMark, iconButton, StateLabel, stateTone, taskBot } from "./task-parts";
import type { TaskVoice } from "./task-reply-box";
import { TaskThreadView } from "./task-thread-view";

export type PanelProps = {
  tasks: readonly TaskThread[];
  selectedId: string | null;
  onSelect: (agentId: string | null) => void;
  onClose: () => void;
  resolved: ReadonlySet<string>;
  onToggleResolved: (agentId: string) => void;
  onStop?: (task: TaskThread) => Promise<unknown>;
  /** Sends a reply to the helper's card; absent where the chat can't take one. */
  onReply?: (
    task: TaskThread,
    text: string,
    files: File[],
    clientNonce: string,
    imageHandling?: "file",
  ) => Promise<unknown>;
  onShowInChat?: (messageId: string) => void;
  /** Dictation for the reply boxes; absent where the account can't dictate. */
  voice?: TaskVoice | null;
  /** Where pictures a task made are read from, for their thumbnails. */
  artifactTarget?: ArtifactTarget;
  /** The chat's bots, where it has several: each task shows whose it is. */
  members?: readonly TaskBot[];
  /** The reader, so a reply from another member is told apart from their own. */
  meId?: string;
  now?: Date;
};

/** The side panel's task view: this chat's threads, or one thread as its own chat. */
export function TaskThreadsPanel(props: PanelProps) {
  const selected = props.tasks.find((task) => task.agentId === props.selectedId);
  // Each view settles in with a short fade, which readers who ask for less motion don't get.
  const enter = "motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-200";
  // The list stays mounted under a thread, so its search and filters are there on return.
  return (
    <>
      {selected ? (
        <div key={selected.agentId} className={cn("flex min-h-full flex-col", enter)}>
          <TaskThreadView task={selected} {...props} />
        </div>
      ) : null}
      <div key="list" hidden={Boolean(selected)} className={cn("flex min-h-full flex-col", enter)}>
        <TaskThreadList {...props} />
      </div>
    </>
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
  // A search opens the finished group on its matches; folding it again holds for that search.
  const [foldedSearch, setFoldedSearch] = useState<string | null>(null);
  const clock = useNow(fixedNow ? null : 60_000);
  const now = useMemo(() => fixedNow ?? new Date(clock), [fixedNow, clock]);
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
    .map((task) => ({ task, state: taskDisplayState(task, resolved) }))
    .sort((a, b) => stateOrder[a.state] - stateOrder[b.state]);
  // Three plain groups: what waits on the reader, what is running, and what is over, folded away.
  const needsYou = shown.filter(
    ({ state }) => state === "input" || state === "review" || state === "failed",
  );
  const running = shown.filter(({ state }) => state === "working");
  const finished = shown.filter(({ state }) => state === "done" || state === "stopped");
  const finishedOpen = needle
    ? showFinished || (finished.length > 0 && foldedSearch !== needle)
    : showFinished;
  const toggleFinished = () => {
    if (!needle) setShowFinished(!showFinished);
    else if (finishedOpen) {
      setShowFinished(false);
      setFoldedSearch(needle);
    } else setShowFinished(true);
  };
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
          {bot ? <BotMark bot={bot} showName={false} className="shrink-0" /> : null}
          {waits ? (
            <span
              className={cn("shrink-0 text-body-sm", stateTone(state) ?? "text-muted-foreground")}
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
  const heading = "px-2.5 pt-4 pb-1 first:pt-0";
  return (
    <section
      data-testid="task-threads-panel"
      aria-label={t`Tasks`}
      className="-mb-[17px] flex min-h-full flex-col"
    >
      <header className="sticky top-0 z-10 -mx-5 bg-background px-5 pt-3 pb-3 md:pt-2 md:pb-4">
        <div className="flex h-9 items-center gap-1">
          <SectionHeading as="h2" className="min-w-0 flex-1 truncate">
            <Trans>Tasks</Trans>
          </SectionHeading>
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
          <div data-testid="task-threads-empty" className="px-2.5 text-body">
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
            <SectionHeading variant="label" data-testid="task-group-needs-you" className={heading}>
              <Trans>Needs you</Trans>
            </SectionHeading>
            <ul>{needsYou.map(row)}</ul>
          </>
        ) : null}
        {running.length > 0 ? (
          <>
            <SectionHeading variant="label" data-testid="task-group-running" className={heading}>
              <Trans>In progress</Trans>
            </SectionHeading>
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
              data-count={finished.length}
              aria-expanded={finishedOpen}
              onClick={toggleFinished}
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
