import * as z from "zod";

const label = z.string().trim().min(1).max(100);
const hour = z.number().int().min(0).max(23);
const minute = z.number().int().min(0).max(59);
/** Android's Clock app takes at most a day. */
const seconds = z.number().int().min(1).max(86_400);

export const PhoneAlarmActions = {
  set_alarm: z.strictObject({ hour, minute, label }),
  start_timer: z.strictObject({ seconds, label }),
  list_alarms: z.strictObject({}),
  /** `alarm` tells the owner on the approval card which one the id means. */
  cancel_alarm: z.strictObject({ id: z.uuid(), alarm: label }),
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

export const PhoneAlarmResults = {
  set_alarm: saved,
  start_timer: saved,
  list_alarms: z.object({
    alarms: z
      .array(
        z.union([z.object({ id: z.uuid(), hour, minute }), z.object({ id: z.uuid(), seconds })]),
      )
      .max(200),
  }),
  cancel_alarm: z.object({ id: z.uuid() }),
};
