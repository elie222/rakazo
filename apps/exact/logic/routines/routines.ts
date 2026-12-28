import type { Routine, RoutineWatch, RpcInput, ThinkingLevel } from "@rakazo/contracts";
import { parseModelOptionKey } from "@rakazo/core/model-providers";
import type { CronPresetInput, CronUnit } from "@rakazo/core/routine-presets";
import {
  CRON_FREQ_LABELS,
  CRON_FREQS,
  clampIntervalAmount,
  cronFromPreset,
  cronIntervalAmounts,
  defaultCronPreset,
  isOneShotRoutineCrons,
  ROUTINE_DEFAULT_NAME,
  ROUTINE_DEFAULT_PROMPT,
  ROUTINE_NAME_MAX_LENGTH,
  ROUTINE_SCHEDULE_TIMES,
  ROUTINE_WATCH_DEFAULT_MINUTES,
  ROUTINE_WATCH_MIN_MINUTES,
  routineCanEnd,
  routineComputerUpdate,
  routineDraftEndsAt,
  routineEndUpdate,
  routineEventTriggered,
  routineNeedsOneShotArm,
  routineScheduleUsesTime,
  routineWatchNarrowable,
  wallClock,
  zonedDateTime,
} from "@rakazo/core/routine-presets";
import type { Result, Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rpc } from "../api/client.ts";
import { openedRoutines, routineEdit, routineRow } from "./routine-edit.ts";
import { routineEventFiltersFromDraft } from "./routine-event-filters.ts";
import { mcpWatchInput } from "./routine-mcp-events.ts";
import { subscriptionsForSave } from "./routine-subscriptions.ts";

type Draft = Result<"routineEdit">["draft"];
type ScheduleDraft = Draft["schedules"][number];

const UNITS: CronUnit[] = ["minutes", "hours", "days"];
// Every amount a select can hold: each unit's choices, and one kept from another unit.
const AMOUNTS = cronIntervalAmounts("minutes");

function preset(schedule: Pick<ScheduleDraft, "freq" | "time" | "amount" | "unit" | "cron">) {
  const freq = CRON_FREQS.find((value) => value === schedule.freq);
  if (freq === undefined) return null;
  const unit = UNITS.find((value) => value === schedule.unit) ?? "minutes";
  const input: CronPresetInput = {
    freq,
    time: schedule.time,
    n: Number(schedule.amount),
    unit,
    cron: schedule.cron,
  };
  return input;
}

// Every expression a preset can write, so switching to Advanced starts from the schedule as drafted.
type PresetCron = { freq: string; time: string; amount: string; unit: string; cron: string };

function presetCrons(): PresetCron[] {
  const base = { time: "", amount: "", unit: "" };
  return CRON_FREQS.filter((freq) => freq !== "Advanced").flatMap((freq): PresetCron[] => {
    if (freq === "Interval") {
      return UNITS.flatMap((unit) =>
        AMOUNTS.map((n) => ({
          ...base,
          freq,
          amount: String(n),
          unit,
          cron: cronFromPreset({ freq, n, unit }),
        })),
      );
    }
    if (!routineScheduleUsesTime(freq)) return [{ ...base, freq, cron: cronFromPreset({ freq }) }];
    return ROUTINE_SCHEDULE_TIMES.map((time) => ({
      ...base,
      freq,
      time,
      cron: cronFromPreset({ freq, time }),
    }));
  });
}

// What changing an interval's unit makes of each amount, as the web's unit select does.
function intervals() {
  return UNITS.flatMap((unit) =>
    AMOUNTS.map((from) => {
      const amount = clampIntervalAmount(from, unit);
      return {
        unit,
        from: String(from),
        amount: String(amount),
        amounts: cronIntervalAmounts(unit, amount).map(String),
      };
    }),
  );
}

function draftCrons(schedules: ScheduleDraft[]): string[] {
  return schedules.flatMap((schedule) => {
    const input = preset(schedule);
    return input ? [cronFromPreset(input)] : [];
  });
}

function eventTriggered(draft: Draft): boolean {
  return (
    draft.external.length > 0 ||
    routineEventTriggered({
      webhookEnabled: draft.webhook,
      githubEnabled: draft.github,
      messageProvider: draft.message || null,
      emailSenders: draft.email === "owner" || draft.email === "domain" ? draft.email : null,
    })
  );
}

const WATCH_KINDS = [
  { value: "files", label: "Files or folders on the computer" },
  { value: "http", label: "An HTTPS endpoint" },
  { value: "restock", label: "Product availability" },
  { value: "command", label: "A command's output" },
  { value: "tool", label: "An integration tool" },
  { value: "mcp", label: "An MCP event" },
] as const;

function lines(text: string, separator: string): string[] {
  return text
    .split(separator)
    .map((item) => item.trim())
    .filter(Boolean);
}

function httpsUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash && !url.port;
  } catch {
    return false;
  }
}

function toolArgs(text: string): Record<string, unknown> {
  let args: unknown;
  try {
    args = JSON.parse(text.trim() || "{}");
  } catch {
    throw new Refusal("Tool arguments must be JSON");
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Refusal("Tool arguments must be a JSON object");
  }
  return args as Record<string, unknown>;
}

/** The change trigger as the api takes it, or a refusal naming what is missing. */
function watchInput(watch: Draft["watch"], saved: RoutineWatch | null): RoutineWatch {
  const every = Math.round(Number(watch.every) || ROUTINE_WATCH_DEFAULT_MINUTES);
  const base = {
    everyMinutes: Math.min(1440, Math.max(ROUTINE_WATCH_MIN_MINUTES, every)),
    loud: watch.loud,
  };
  if (watch.kind === "mcp") return mcpWatchInput(watch, base.everyMinutes, saved);
  const fields = lines(watch.track, ",");
  const track = fields.length ? { track: fields } : {};
  if (watch.kind === "files") {
    const paths = lines(watch.paths, "\n");
    if (!paths.length) throw new Refusal("Add a file or folder to watch");
    return { ...base, kind: "files", paths };
  }
  if (watch.kind === "command") {
    if (!watch.command.trim()) throw new Refusal("Add a command to run");
    return { ...base, kind: "command", command: watch.command.trim(), ...track };
  }
  if (watch.kind === "http" || watch.kind === "restock") {
    if (!httpsUrl(watch.url.trim())) throw new Refusal("Enter an HTTPS URL");
    if (watch.kind === "restock") {
      const variant = watch.variant.trim();
      return { ...base, kind: "restock", url: watch.url.trim(), ...(variant ? { variant } : {}) };
    }
    return { ...base, kind: "http", url: watch.url.trim(), ...track };
  }
  if (!watch.tool.trim()) throw new Refusal("Pick a tool to check");
  return { ...base, kind: "tool", tool: watch.tool.trim(), args: toolArgs(watch.args), ...track };
}

function routineModel(draft: Draft) {
  const model = draft.modelKey ? parseModelOptionKey(draft.modelKey) : null;
  return {
    modelProvider: model?.provider ?? null,
    modelId: model?.modelId ?? null,
    thinkingLevel: (model && draft.thinking ? draft.thinking : null) as ThinkingLevel | null,
  };
}

function updateInput(
  routine: Routine,
  draft: Draft,
  crons: string[],
  watch: RoutineWatch | null,
): RpcInput<"routines/update"> {
  const name = draft.name.trim() || ROUTINE_DEFAULT_NAME;
  const prompt = draft.prompt.trim() || ROUTINE_DEFAULT_PROMPT;
  const repeats = routineCanEnd(crons, watch !== null, eventTriggered(draft));
  const needsRunTime = routineNeedsOneShotArm(routine, crons);
  if (needsRunTime && !draft.runAtLocal) throw new Refusal("Choose a run time.");
  const runAt = needsRunTime ? zonedDateTime(draft.runAtLocal, routine.timezone) : null;
  if (needsRunTime && (!runAt || runAt.getTime() <= Date.now()))
    throw new Refusal("Run time must be in the future.");
  const model = routineModel(draft);
  return {
    routineId: routine.id,
    name,
    prompt,
    crons,
    // On or off only when this save changes it, so a stale draft cannot undo a change made elsewhere.
    ...(runAt
      ? { runAt: runAt.toISOString(), active: true }
      : draft.active !== routine.active
        ? { active: draft.active }
        : {}),
    watch,
    ...(draft.inChat !== routine.inChat ? { inChat: draft.inChat } : {}),
    ...routineComputerUpdate(routine, {
      // The fallback prompt is not text the owner saw, so it is never approved.
      useComputer: draft.useComputer && Boolean(draft.prompt.trim()),
      name,
      prompt,
      eventTriggered: eventTriggered(draft),
    }),
    ...(model.modelProvider !== routine.modelProvider ||
    model.modelId !== routine.modelId ||
    model.thinkingLevel !== routine.thinkingLevel
      ? model
      : {}),
    ...routineEndUpdate(routine, draft.endsOn, repeats),
  };
}

export const routineSources: Pick<
  Sources,
  | "routines"
  | "routineTimezone"
  | "routineScheduleOptions"
  | "routineTiming"
  | "routineEdit"
  | "saveRoutine"
  | "setRoutineActive"
  | "removeRoutine"
  | "runRoutine"
  | "stopRoutineRun"
> = {
  routines: async ([botId], store) => {
    const routines = await rpc(store, "routines/list", { botId, includeActiveRuns: true });
    return routines.map(routineRow);
  },

  stopRoutineRun: ([botId, routineId, runId], store) =>
    reply(async () => {
      await rpc(store, "routines/stopRun", { botId, routineId, runId });
    }),

  routineEdit,

  // Only a new routine follows the account or device. Copies keep the original schedule.
  routineTimezone: async ([deviceZone, savedZone], store) => {
    let timezone = savedZone;
    const { error } = await reply(async () => {
      if (timezone) return;
      const me = await rpc(store, "me", {}, { space: null });
      timezone = me.timezone ?? deviceZone;
    });
    const today = timezone ? wallClock(new Date(), timezone).slice(0, 10) : "";
    return { timezone, today, error };
  },

  routineScheduleOptions: () => {
    const base = defaultCronPreset();
    return {
      nameLimit: ROUTINE_NAME_MAX_LENGTH,
      frequencies: CRON_FREQS.map((value) => ({
        value,
        label: CRON_FREQ_LABELS[value],
        timed: routineScheduleUsesTime(value),
      })),
      times: [...ROUTINE_SCHEDULE_TIMES],
      intervals: intervals(),
      presetCrons: presetCrons(),
      defaultTime: base.time,
      defaultAmount: String(base.n),
      defaultUnit: base.unit,
      defaultCron: cronFromPreset(base),
      watchKinds: WATCH_KINDS.map((kind) => ({ ...kind, timed: false })),
      watchMinutes: String(ROUTINE_WATCH_DEFAULT_MINUTES),
    };
  },

  // Whether the draft repeats, so an end date applies: not a sole @once, nor an outside event.
  routineTiming: ([draft, canArm]) => {
    const crons = draftCrons(draft.schedules);
    return {
      canNarrowWatch:
        draft.watch.on &&
        routineWatchNarrowable({
          kind: draft.watch.kind,
          track: lines(draft.watch.track, ","),
        }),
      canEnd: routineCanEnd(crons, draft.watch.on, eventTriggered(draft)),
      needsRunTime: canArm && isOneShotRoutineCrons(crons),
    };
  },

  saveRoutine: ([botId, routineId, draft, timezone], store) =>
    reply(async () => {
      if (
        draft.schedules.some((schedule) => schedule.freq === "Advanced" && !schedule.cron.trim())
      ) {
        throw new Refusal("Enter a cron expression.");
      }
      const opened = routineId ? openedRoutines.get(routineId) : undefined;
      if (routineId && !opened) throw new Refusal("This routine no longer exists.");
      const crons = draftCrons(draft.schedules);
      const input = draft.watch.on ? watchInput(draft.watch, opened?.watch ?? null) : null;
      if (!crons.length && !input && !eventTriggered(draft)) {
        throw new Refusal("Add a trigger to run this routine.");
      }
      const conditions = routineEventFiltersFromDraft(draft, input);
      const watch =
        input && (conditions.edited || conditions.filters.watch)
          ? { ...input, filter: conditions.filters.watch ?? null }
          : input;
      const { subscriptions, original, unchanged } = subscriptionsForSave(
        draft,
        conditions.filters,
      );
      const eventFilters = conditions.filters.watch ? { watch: conditions.filters.watch } : {};
      const update = opened ? updateInput(opened, draft, crons, watch) : null;
      const hadInbound = opened && original.some((s) => s.kind === "webhook" || s.kind === "git");
      if ((draft.webhook || draft.github) && !hadInbound) {
        await rpc(store, "bots/ensureWebhookSecret", { botId });
      }
      if (update) {
        await rpc(store, "routines/update", {
          ...update,
          ...(!unchanged || conditions.edited
            ? { subscriptions, expectedSubscriptions: original }
            : {}),
          ...(conditions.edited ? { eventFilters } : {}),
        });
        return;
      }
      const zone = draft.timezone || timezone;
      await rpc(store, "routines/create", {
        botId,
        name: draft.name.trim() || ROUTINE_DEFAULT_NAME,
        prompt: draft.prompt.trim() || ROUTINE_DEFAULT_PROMPT,
        crons,
        timezone: zone,
        active: draft.active,
        notify: true,
        subscriptions,
        watch,
        ...(conditions.filters.watch ? { eventFilters } : {}),
        inChat: draft.inChat,
        endsAt: routineDraftEndsAt(
          draft.endsOn,
          routineCanEnd(crons, watch !== null, eventTriggered(draft)),
          zone,
        ),
        ...routineModel(draft),
      });
    }),

  setRoutineActive: ([routineId, active], store) =>
    reply(async () => {
      await rpc(store, "routines/update", { routineId, active });
    }),

  removeRoutine: ([routineId], store) =>
    reply(async () => {
      await rpc(store, "routines/remove", { routineId });
    }),

  runRoutine: ([routineId], store) =>
    reply(async () => {
      await rpc(store, "routines/testRun", { routineId });
    }),
};
