import type { CronFreq, CronPresetInput } from "@rakazo/core/routine-presets";
import {
  CRON_FREQS,
  cronFromPreset,
  cronIntervalAmounts,
  defaultCronPreset,
  ROUTINE_NAME_MAX_LENGTH,
  ROUTINE_SCHEDULE_TIMES,
  routineDraftEndsAt,
  routineRepeats,
  routineScheduleUsesTime,
  wallClock,
} from "@rakazo/core/routine-presets";
import type { Sources } from "../../app.contract.d.ts";
import { reply, rethrowBake, rpc } from "../api/client.ts";

// The web's labels, where the value alone does not say which day.
const FREQUENCY_LABELS: Record<CronFreq, string> = {
  "Every hour": "Every hour",
  "Every day": "Every day",
  Weekdays: "Weekdays",
  "Every week": "Every Monday",
  "Every month": "Monthly on the 1st",
  Interval: "Interval",
  Advanced: "Advanced",
};

type ScheduleDraft = { freq: string; time: string; amount: string; unit: string; cron: string };

function preset(schedule: ScheduleDraft): CronPresetInput | null {
  const freq = CRON_FREQS.find((value) => value === schedule.freq);
  if (freq === undefined) return null;
  const unit = schedule.unit === "hours" || schedule.unit === "days" ? schedule.unit : "minutes";
  return { freq, time: schedule.time, n: Number(schedule.amount), unit, cron: schedule.cron };
}

const amounts = (unit: "minutes" | "hours" | "days") => cronIntervalAmounts(unit).map(String);

export const routineSources: Pick<
  Sources,
  "routines" | "routineTimezone" | "routineScheduleOptions" | "routinePresetCrons" | "createRoutine"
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

  routineTimezone: async ([deviceZone], store) => {
    let timezone = deviceZone;
    try {
      const me = await rpc(store, "me", {}, { space: null });
      timezone = me.timezone ?? timezone;
    } catch (error) {
      rethrowBake(error);
    }
    return { timezone, today: wallClock(new Date(), timezone).slice(0, 10) };
  },

  routineScheduleOptions: () => {
    const base = defaultCronPreset();
    return {
      nameLimit: ROUTINE_NAME_MAX_LENGTH,
      frequencies: CRON_FREQS.map((value) => ({
        value,
        label: FREQUENCY_LABELS[value],
        timed: routineScheduleUsesTime(value),
      })),
      times: [...ROUTINE_SCHEDULE_TIMES],
      minuteAmounts: amounts("minutes"),
      hourAmounts: amounts("hours"),
      dayAmounts: amounts("days"),
      defaultTime: base.time,
      defaultAmount: String(base.n),
      defaultUnit: base.unit,
      defaultCron: cronFromPreset(base),
    };
  },

  routinePresetCrons: ([schedules]) =>
    schedules.map((schedule) => {
      const input = preset(schedule);
      return { id: schedule.id, cron: input ? cronFromPreset({ ...input, cron: "" }) : "" };
    }),

  createRoutine: ([botId, name, prompt, active, schedules, endsOn, timezone], store) =>
    reply(async () => {
      const crons = schedules.flatMap((schedule) => {
        const input = preset(schedule);
        return input ? [cronFromPreset(input)] : [];
      });
      await rpc(store, "routines/create", {
        botId,
        name: name.trim() || "Routine",
        prompt: prompt.trim() || "Check in.",
        crons,
        timezone,
        active,
        notify: true,
        endsAt: routineDraftEndsAt(endsOn, routineRepeats(crons, false), timezone),
      });
    }),
};
