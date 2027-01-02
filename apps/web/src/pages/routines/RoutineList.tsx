import { t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { Routine, RoutineEventTrigger } from "@rakazo/contracts";
import type { CronLabels } from "@rakazo/core";
import {
  ENGLISH_CRON_LABELS,
  formatCron,
  formatRoutineEnd,
  isOneShotRoutineCrons,
} from "@rakazo/core";
import { cronLabels } from "@rakazo/i18n/cron";
import { routineEventFilterText, routineMessageTriggerLabel } from "@rakazo/i18n/routine-event";
import type { RoutineModels } from "@rakazo/i18n/routine-model";
import { Button, Empty, EmptyHeader, EmptyMedia, EmptyTitle, Switch } from "@rakazo/ui-web";
import type { LucideIcon } from "lucide-react";
import {
  Clock,
  Eye,
  GitBranch,
  Globe,
  Mail,
  MessageSquare,
  Play,
  Plus,
  Repeat,
} from "lucide-react";
import { OwnerLabel } from "./routine-editor/access-note";

export function routineTriggerSummary(
  routine: Routine,
  labels: CronLabels = ENGLISH_CRON_LABELS,
  locale = "en",
): string {
  if (!routine.active) return t`Paused`;
  // Schedules first: they say when it runs, so they matter most when the line is cut off.
  const parts: string[] = routine.crons.map((cron) => formatCron(cron, labels));
  // Each event trigger says what narrows it, so two conditions never read as one.
  const event = (label: string, trigger: RoutineEventTrigger) => {
    const words = routineEventFilterText(trigger, routine.eventFilters[trigger], locale);
    parts.push(words ? t`${label} with ${words}` : label);
  };
  if (routine.watch) event(t`When something changes`, "watch");
  if (routine.endsAt) {
    const end = formatRoutineEnd(routine.endsAt, routine.timezone, locale);
    parts.push(t`until ${end}`);
  }
  if (routine.messageProvider) event(routineMessageTriggerLabel(routine.messageProvider), "chat");
  if (routine.emailSenders) event(t({ message: "Email", context: "routine trigger" }), "email");
  if (routine.webhookEnabled) event(t`When a webhook fires`, "webhook");
  if (routine.githubEnabled) event(t`Git event`, "git");
  return parts.length > 0 ? parts.join(", ") : t`No trigger`;
}

/** The icon of the trigger the summary leads with. */
function routineTriggerIcon(routine: Routine): LucideIcon {
  if (routine.crons.length > 0) return Clock;
  if (routine.watch) return Eye;
  if (routine.messageProvider) return MessageSquare;
  if (routine.emailSenders) return Mail;
  if (routine.webhookEnabled) return Globe;
  if (routine.githubEnabled) return GitBranch;
  return Clock;
}

/** How many routines a preview shows before it leaves the rest to the whole list. */
export const ROUTINE_PREVIEW_COUNT = 3;

/** On routines first, soonest next run first; the rest keep their order. */
function upcomingRoutines(routines: Routine[]): Routine[] {
  const next = (routine: Routine) =>
    routine.active && routine.nextRunAt ? Date.parse(routine.nextRunAt) : Number.POSITIVE_INFINITY;
  return [...routines].sort((a, b) => next(a) - next(b));
}

/** A one-shot that already ran cannot run again, so it has no switch to turn back on. */
function finishedOneShot(routine: Routine): boolean {
  return (
    !routine.active &&
    isOneShotRoutineCrons(routine.crons) &&
    !routine.nextRunAt &&
    Boolean(routine.lastRunAt)
  );
}

export function RoutineList({
  routines,
  models,
  loaded,
  runningRoutineId,
  onCreate,
  onEdit,
  onRun,
  onStop,
  onToggle,
  preview = false,
}: {
  /** The first few routines only, for a panel that links to the whole list. */
  preview?: boolean;
  routines: Routine[];
  models?: RoutineModels;
  /** False while a bot's routines are still loading for the first time. */
  loaded: boolean;
  runningRoutineId?: string;
  onCreate: () => void;
  onEdit: (routine: Routine) => void;
  onRun: ((routine: Routine) => void) | undefined;
  onStop: () => void;
  /** Turns a routine on or off from its row. */
  onToggle: (routine: Routine, active: boolean) => void;
}) {
  // An empty list is only "no routines" once the bot's routines have loaded. Until then, or
  // when that read fails, the plain list still offers Create routine.
  if (preview) {
    if (routines.length === 0) {
      // Offered even when the list could not load, so a routine can still be made.
      return (
        <button
          type="button"
          data-testid="routine-create-button"
          onClick={onCreate}
          className="flex min-h-12 w-full items-center justify-between gap-3 rounded-xl bg-muted/50 px-4 text-start text-body text-foreground hover:bg-muted"
        >
          <Trans>New routine</Trans>
          <Plus size={16} strokeWidth={1.6} aria-hidden className="text-muted-foreground" />
        </button>
      );
    }
    return (
      <div>
        {upcomingRoutines(routines)
          .slice(0, ROUTINE_PREVIEW_COUNT)
          .map((routine) => (
            <RoutineListRow
              key={routine.id}
              routine={routine}
              model={models?.display(routine)}
              running={runningRoutineId === routine.id}
              onOpen={() => onEdit(routine)}
              onRun={onRun}
              onStop={onStop}
              onToggle={(active) => onToggle(routine, active)}
            />
          ))}
      </div>
    );
  }
  if (routines.length === 0 && loaded) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Repeat />
          </EmptyMedia>
          <EmptyTitle>
            <Trans>No routines yet</Trans>
          </EmptyTitle>
        </EmptyHeader>
        <Button variant="outline" data-testid="routine-create-button" onClick={onCreate}>
          <Plus />
          <Trans>Create routine</Trans>
        </Button>
      </Empty>
    );
  }
  return (
    <div>
      {routines.map((routine) => (
        <RoutineListRow
          key={routine.id}
          routine={routine}
          model={models?.display(routine)}
          running={runningRoutineId === routine.id}
          onOpen={() => onEdit(routine)}
          onRun={onRun}
          onStop={onStop}
          onToggle={(active) => onToggle(routine, active)}
        />
      ))}
      <button
        type="button"
        data-testid="routine-create-button"
        onClick={onCreate}
        className="flex w-full items-center gap-3 rounded-xl px-2.5 py-2.5 text-start text-body-lg text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <span className="grid h-5 w-5 place-items-center">
          <Plus size={16} strokeWidth={1.6} aria-hidden />
        </span>
        <Trans>Create routine</Trans>
      </button>
    </div>
  );
}

function RoutineListRow({
  routine,
  model,
  running,
  onOpen,
  onRun,
  onStop,
  onToggle,
}: {
  routine: Routine;
  model?: ReturnType<RoutineModels["display"]>;
  running: boolean;
  onOpen: () => void;
  onRun: ((routine: Routine) => void) | undefined;
  onStop: () => void;
  onToggle: (active: boolean) => void;
}) {
  const { t, i18n } = useLingui();
  const scheduleLabels = cronLabels(i18n.locale);
  const TriggerIcon = routineTriggerIcon(routine);
  return (
    <div className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2.5 hover:bg-accent">
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-3 text-start"
      >
        <span className="grid h-5 w-5 place-items-center">
          <TriggerIcon size={16} strokeWidth={1.6} className="text-muted-foreground" aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span
            className="block w-fit max-w-full truncate text-body-lg font-medium text-foreground"
            dir="auto"
          >
            {routine.name}
          </span>
          <span className="flex min-w-0 flex-wrap gap-x-2 text-body-sm text-muted-foreground/80">
            <span className="truncate">
              {routineTriggerSummary(routine, scheduleLabels, i18n.locale)}
            </span>
            <OwnerLabel routine={routine} />
            {model?.status ? <span>{model.status}</span> : null}
            {model ? (
              <span className="flex min-w-0 flex-wrap gap-x-2">
                <span className="truncate">{model.name}</span>
                {model.thinkingLabel ? <span>{model.thinkingLabel}</span> : null}
              </span>
            ) : null}
          </span>
        </span>
      </button>
      {running ? (
        <>
          <span className="shrink-0 text-body-sm text-warning">
            <Trans>Running</Trans>
          </span>
          <Button
            size="xs"
            onClick={onStop}
            className="shrink-0 bg-warning/15 text-warning hover:bg-warning/25"
          >
            <Trans>Stop</Trans>
          </Button>
        </>
      ) : (
        <Button
          variant="ghost"
          size="icon"
          className="shrink-0 text-muted-foreground"
          aria-label={t`Run now`}
          aria-description={routine.name}
          title={t`Run now`}
          disabled={!onRun}
          onClick={() => onRun?.(routine)}
        >
          <Play />
        </Button>
      )}
      <Switch
        checked={routine.active}
        disabled={finishedOneShot(routine)}
        aria-label={t`Turn ${routine.name} on or off`}
        onCheckedChange={onToggle}
      />
    </div>
  );
}
