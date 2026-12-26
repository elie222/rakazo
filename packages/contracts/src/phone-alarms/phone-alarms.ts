import * as z from "zod";

const label = z.string().trim().min(1).max(100);
/** Android's Clock app takes at most a day. */
const seconds = z.number().int().min(1).max(86_400);

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Write time as 24-hour HH:MM.");
const duration = {
  hours: z.number().int().min(1).max(24).optional(),
  minutes: z.number().int().min(1).max(1_440).optional(),
  seconds: seconds.optional(),
};

export function timerSeconds(input: { hours?: number; minutes?: number; seconds?: number }) {
  return (input.hours ?? 0) * 3_600 + (input.minutes ?? 0) * 60 + (input.seconds ?? 0);
}

const lasts = (input: Parameters<typeof timerSeconds>[0]) =>
  seconds.safeParse(timerSeconds(input)).success;

export const PhoneAlarmActions = {
  set_alarm: z.strictObject({ time, label }),
  start_timer: z.strictObject({ ...duration, label }).refine(lasts, {
    error: "A timer needs hours, minutes or seconds, 24 hours at most in total.",
  }),
  list_alarms: z.strictObject({}),
  /** The card shows what the bot says the id is; the phone cancels nothing if that is wrong. */
  cancel_alarm: z
    .strictObject({ id: z.uuid(), time: time.optional(), ...duration, label: label.optional() })
    .refine((input) => (input.time ? timerSeconds(input) === 0 : lasts(input)), {
      error: "Pass the alarm's time, or the timer's hours, minutes or seconds.",
    }),
};

export const PhoneAlarmOperation = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("set_alarm"), input: PhoneAlarmActions.set_alarm }),
  z.strictObject({ action: z.literal("start_timer"), input: PhoneAlarmActions.start_timer }),
  z.strictObject({ action: z.literal("list_alarms"), input: PhoneAlarmActions.list_alarms }),
  z.strictObject({ action: z.literal("cancel_alarm"), input: PhoneAlarmActions.cancel_alarm }),
]);
export type PhoneAlarmOperation = z.infer<typeof PhoneAlarmOperation>;

/** An iPhone gives the alarm's id. Android's Clock app takes the request but never confirms it. */
const saved = z.union([z.object({ id: z.uuid() }), z.object({ checkClockApp: z.literal(true) })]);
/** The day it rings by the phone's clock, which can be in another time zone than the account. */
const rings = z.object({ ringsOn: z.iso.date() });

export const PhoneAlarmResults = {
  set_alarm: saved.and(rings),
  start_timer: saved,
  list_alarms: z.object({
    alarms: z
      .array(
        z.union([
          z.object({ id: z.uuid(), time, label: label.optional() }),
          z.object({ id: z.uuid(), seconds, label: label.optional() }),
        ]),
      )
      .max(200),
  }),
  cancel_alarm: z.object({ id: z.uuid() }),
};
