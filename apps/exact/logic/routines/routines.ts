import type { CronPresetInput, CronUnit } from "@rakazo/core/routine-presets";
import {
  CRON_FREQ_LABELS,
  CRON_FREQS,
  clampIntervalAmount,
  cronFromPreset,
  cronIntervalAmounts,
  defaultCronPreset,
  ROUTINE_DEFAULT_NAME,
  ROUTINE_DEFAULT_PROMPT,
  ROUTINE_NAME_MAX_LENGTH,
  ROUTINE_SCHEDULE_TIMES,
  routineDraftEndsAt,
  routineRepeats,
  routineScheduleUsesTime,
  wallClock,
} from "@rakazo/core/routine-presets";
import type { Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rpc } from "../api/client.ts";

type ScheduleDraft = { freq: string; time: string; amount: string; unit: string; cron: string };

const UNITS: CronUnit[] = ["minutes", "hours", "days"];
// Every amount a select can hold: each unit's choices, and one kept from another unit.
const AMOUNTS = cronIntervalAmounts("minutes");

function preset(schedule: ScheduleDraft): CronPresetInput | null {
  const freq = CRON_FREQS.find((value) => value === schedule.freq);
  if (freq === undefined) return null;
  const unit = UNITS.find((value) => value === schedule.unit) ?? "minutes";
  return { freq, time: schedule.time, n: Number(schedule.amount), unit, cron: schedule.cron };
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

export const routineSources: Pick<
  Sources,
  | "routines"
  | "routineTimezone"
  | "routineScheduleOptions"
  | "routineScheduleRepeats"
  | "createRoutine"
> = {
  routines: async ([botId], store) => {
    const routines = await rpc(store, "routines/list", { botId });
    return routines.map((routine) => ({
      id: routine.id,
      name: routine.name,
      active: routine.active,
      next: routine.nextRunAt ? Date.parse(routine.nextRunAt) : 0,
    }));
  },

  // The account's zone, or this device's when the account names none.
  routineTimezone: async ([deviceZone], store) => {
    let timezone = "";
    const { error } = await reply(async () => {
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
    };
  },

  // Whether the drafted schedules repeat, so an end date applies (a sole @once does not).
  routineScheduleRepeats: ([schedules]) => routineRepeats(draftCrons(schedules), false),

  createRoutine: ([botId, name, prompt, active, schedules, endsOn, timezone], store) =>
    reply(async () => {
      if (schedules.some((schedule) => schedule.freq === "Advanced" && !schedule.cron.trim())) {
        throw new Refusal("Enter a cron expression.");
      }
      const crons = draftCrons(schedules);
      await rpc(store, "routines/create", {
        botId,
        name: name.trim() || ROUTINE_DEFAULT_NAME,
        prompt: prompt.trim() || ROUTINE_DEFAULT_PROMPT,
        crons,
        timezone,
        active,
        notify: true,
        endsAt: routineDraftEndsAt(endsOn, routineRepeats(crons, false), timezone),
      });
    }),
};
