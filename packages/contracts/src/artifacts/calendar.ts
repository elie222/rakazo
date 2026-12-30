import * as z from "zod";
import { Id, IsoDate } from "../ids.js";

const CalendarEntrySourceSchema = z.enum(["collection", "routine", "meeting", "meeting_booking"]);

export const CalendarEntryStatusSchema = z.enum(["planned", "done", "cancelled"]);
export type CalendarEntryStatus = z.infer<typeof CalendarEntryStatusSchema>;

export const CalendarEntrySchema = z.object({
  id: z.string(),
  source: CalendarEntrySourceSchema,
  title: z.string(),
  startsAt: IsoDate,
  endsAt: IsoDate.nullable(),
  allDay: z.boolean(),
  status: CalendarEntryStatusSchema.nullable(),
  notes: z.string().nullable(),
  editable: z.boolean(),
  collectionId: Id.nullable(),
  recordId: Id.nullable(),
  routineId: Id.nullable(),
  botId: Id.nullable(),
  meetingSessionId: Id.nullable(),
});
export type CalendarEntry = z.infer<typeof CalendarEntrySchema>;

const MAX_CALENDAR_RANGE_MS = 186 * 24 * 60 * 60 * 1000;

export const CalendarRangeInput = z
  .object({
    from: IsoDate,
    to: IsoDate,
    includeCancelled: z.boolean().optional(),
  })
  .refine(
    (value) => {
      const span = new Date(value.to).getTime() - new Date(value.from).getTime();
      return span > 0 && span <= MAX_CALENDAR_RANGE_MS;
    },
    { message: "Calendar range must be positive and at most 186 days" },
  );
export type CalendarRangeInput = z.infer<typeof CalendarRangeInput>;

export const CreateCalendarEntryInput = z.object({
  title: z.string().trim().min(1).max(200),
  startsAt: IsoDate,
  endsAt: IsoDate.nullable().optional(),
  allDay: z.boolean().default(false),
  notes: z.string().max(4000).nullable().optional(),
  status: CalendarEntryStatusSchema.default("planned"),
});
export type CreateCalendarEntryInput = z.infer<typeof CreateCalendarEntryInput>;

export const UpdateCalendarEntryInput = z.object({
  recordId: Id,
  title: z.string().trim().min(1).max(200).optional(),
  startsAt: IsoDate.optional(),
  endsAt: IsoDate.nullable().optional(),
  allDay: z.boolean().optional(),
  notes: z.string().max(4000).nullable().optional(),
  status: CalendarEntryStatusSchema.optional(),
});
export type UpdateCalendarEntryInput = z.infer<typeof UpdateCalendarEntryInput>;

export const DeleteCalendarEntryInput = z.object({
  recordId: Id,
});
export type DeleteCalendarEntryInput = z.infer<typeof DeleteCalendarEntryInput>;
