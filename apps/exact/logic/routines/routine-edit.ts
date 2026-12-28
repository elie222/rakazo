import type { Routine, RoutineEventTrigger } from "@rakazo/contracts";
import { modelOptionKey } from "@rakazo/core/model-providers";
import type { CronPreset, CronUnit } from "@rakazo/core/routine-presets";
import {
  CRON_FREQ_LABELS,
  CRON_FREQS,
  cronIntervalAmounts,
  defaultArmRunAtLocal,
  draftFromRoutine,
  formatCron,
  formatRoutineEnd,
  isOneShotRoutineCrons,
  ROUTINE_SCHEDULE_TIMES,
  ROUTINE_WATCH_DEFAULT_MINUTES,
  routineCopy,
  routineNeedsOneShotArm,
  routineScheduleUsesTime,
} from "@rakazo/core/routine-presets";
import type { Result, Sources } from "../../app.contract.d.ts";
import { rpc } from "../api/client.ts";
import { eventFilterLabel, routineConditionDraft } from "./routine-event-filters.ts";
import { subscriptionDraft } from "./routine-subscriptions.ts";

type Edit = Result<"routineEdit">;
type Draft = Edit["draft"];

/** Each routine as it was when the editor opened it, so a save sends only what the person changed. */
export const openedRoutines = new Map<string, Routine>();

/** The web's line under a routine's name: its schedules first, then its other triggers. */
function summary(routine: Routine): string {
  if (!routine.active) return "Paused";
  const parts = routine.crons.map((cron) => formatCron(cron));
  const event = (label: string, trigger: RoutineEventTrigger) => {
    const condition = eventFilterLabel(trigger, routine.eventFilters?.[trigger]);
    return condition ? `${label} (${condition})` : label;
  };
  if (routine.watch) parts.push(event("When something changes", "watch"));
  if (routine.endsAt)
    parts.push(`until ${formatRoutineEnd(routine.endsAt, routine.timezone, "en")}`);
  if (routine.messageProvider === "slack") parts.push(event("Slack message", "chat"));
  else if (routine.messageProvider === "teams") parts.push(event("Teams message", "chat"));
  else if (routine.messageProvider) parts.push(event("Message event", "chat"));
  if (routine.emailSenders) parts.push(event("Email", "email"));
  if (routine.webhookEnabled) parts.push(event("When a webhook fires", "webhook"));
  if (routine.githubEnabled) parts.push(event("Git event", "git"));
  for (const sub of routine.subscriptions ?? []) {
    if (sub.kind === "event") parts.push(`Space event · ${sub.topic}`);
    if (sub.kind === "app") parts.push("App event");
  }
  return parts.length ? parts.join(", ") : "No trigger";
}

/** A one-time routine that already ran cannot run again, so it has no switch to turn back on. */
function finishedOneShot(routine: Routine): boolean {
  return (
    !routine.active &&
    isOneShotRoutineCrons(routine.crons) &&
    !routine.nextRunAt &&
    Boolean(routine.lastRunAt)
  );
}

function ownerName(routine: Routine): string {
  return routine.runsAs && !routine.runsAs.isViewer ? routine.runsAs.name : "";
}

export function routineRow(routine: Routine): Result<"routines">[number] {
  const needsRunTime = routineNeedsOneShotArm(routine, routine.crons);
  return {
    id: routine.id,
    name: routine.name,
    active: routine.active,
    summary: summary(routine),
    owner: ownerName(routine),
    model: routine.modelProvider && routine.modelId ? routine.modelId : "",
    canToggle: !finishedOneShot(routine) && (!needsRunTime || routine.editable !== false),
    needsRunTime,
    activeRunId: routine.activeRunId ?? "",
  };
}

const FREQUENCIES = CRON_FREQS.map((value) => ({
  value,
  label: CRON_FREQ_LABELS[value],
  timed: routineScheduleUsesTime(value),
}));

function watchDraft(routine: Pick<Routine, "watch"> | null): Draft["watch"] {
  const watch = routine?.watch ?? null;
  const event = watch?.kind === "mcp" ? watch.mcpEvent : undefined;
  return {
    on: watch !== null,
    kind: watch?.kind ?? "files",
    paths: watch?.kind === "files" ? watch.paths.join("\n") : "",
    command: watch?.kind === "command" ? watch.command : "",
    url: watch && "url" in watch ? watch.url : "",
    variant: watch?.variant ?? "",
    tool: watch?.kind === "tool" ? watch.tool : "",
    args: JSON.stringify(
      event?.arguments ?? (watch?.kind === "tool" ? watch.args : undefined) ?? {},
    ),
    track: (watch?.track ?? []).join(", "),
    every: String(watch?.everyMinutes ?? ROUTINE_WATCH_DEFAULT_MINUTES),
    loud: watch?.loud ?? false,
    serverId: event?.serverId ?? "",
    eventName: event?.name ?? "",
    filterEdits: [],
  };
}

export function blankDraft(): Draft {
  return {
    name: "",
    prompt: "",
    active: true,
    schedules: [],
    endsOn: "",
    runAtLocal: "",
    webhook: false,
    github: false,
    message: "",
    email: "",
    modelKey: "",
    thinking: "",
    inChat: false,
    useComputer: false,
    watch: watchDraft(null),
    conditions: [],
    original: "[]",
    external: [],
    timezone: "",
  };
}

function draftOf(routine: Routine): Draft {
  const { legacy, external, original } = subscriptionDraft(routine);
  const base = draftFromRoutine(routine);
  return {
    name: base.name,
    prompt: base.prompt,
    active: base.active,
    schedules: base.schedules.map((schedule: CronPreset, id: number) => {
      const unit: CronUnit = schedule.unit;
      return {
        id,
        freq: schedule.freq,
        timed: routineScheduleUsesTime(schedule.freq),
        time: schedule.time,
        amount: String(schedule.n),
        unit,
        cron: schedule.freq === "Advanced" ? schedule.cron : "",
        frequencies: FREQUENCIES,
        times: [...ROUTINE_SCHEDULE_TIMES],
        amounts: cronIntervalAmounts(unit, schedule.n).map(String),
      };
    }),
    endsOn: base.endsOn,
    runAtLocal: routineNeedsOneShotArm(routine, routine.crons)
      ? defaultArmRunAtLocal(routine.timezone)
      : "",
    webhook: legacy.webhookEnabled,
    github: legacy.githubEnabled,
    message: legacy.messageProvider ?? "",
    email: legacy.emailSenders ?? "",
    modelKey:
      routine.modelProvider && routine.modelId
        ? modelOptionKey(routine.modelProvider, routine.modelId)
        : "",
    thinking: routine.thinkingLevel ?? "",
    inChat: routine.inChat,
    useComputer: routine.useComputer ?? false,
    watch: watchDraft(routine),
    original,
    external,
    conditions: routineConditionDraft(legacy.eventFilters),
    timezone: routine.timezone,
  };
}

function watchStatus(routine: Routine): { status: string; statusFailed: boolean } {
  const state = routine.watch ? routine.watchState : null;
  if (!state) return { status: "", statusFailed: false };
  if (state.outcome === "failed")
    return { status: `Check failed: ${state.detail ?? ""}`, statusFailed: true };
  const at = new Date(state.checkedAt).toLocaleString("en");
  return {
    status: `Last check ${at}: ${state.outcome === "changed" ? "changed" : "no changes"}`,
    statusFailed: false,
  };
}

const blank = (missing: boolean): Edit => ({
  id: "",
  draft: blankDraft(),
  editable: true,
  owner: "",
  copyable: false,
  computer: false,
  canArm: false,
  delayed: false,
  status: "",
  statusFailed: false,
  missing,
});

/** The routine the editor opens, or with `copy` a paused copy of it that saves as a new one. */
export const routineEdit: Sources["routineEdit"] = async ([botId, routineId, copy], store) => {
  if (!routineId) return blank(false);
  const routines = await rpc(store, "routines/list", { botId });
  const routine = routines.find((item) => item.id === routineId);
  if (!routine) return blank(true);
  if (copy) {
    const copied = routineCopy(routine, `${routine.name} (copy)`);
    return copied
      ? { ...blank(false), draft: { ...draftOf(copied), active: false } }
      : blank(false);
  }
  openedRoutines.set(routine.id, routine);
  return {
    id: routine.id,
    draft: draftOf(routine),
    editable: routine.editable !== false,
    owner: ownerName(routine),
    // A one-time routine is set up from chat, so it has no copy.
    copyable: routine.editable === false && !isOneShotRoutineCrons(routine.crons),
    computer: routine.useComputer !== undefined,
    canArm: !routine.nextRunAt && !routine.lastRunAt,
    delayed: routine.active && routine.scheduleDelayed === true,
    ...watchStatus(routine),
    missing: false,
  };
};
