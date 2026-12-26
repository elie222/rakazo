import { oc } from "@orpc/contract";
import { z } from "zod";
import { MeetingCalendarAccountSchema } from "../meetings/calendar.js";
import { WatchInterval } from "../routines/routine-watch.js";

const key = z.string().min(1).max(128);
const target = z.strictObject({ botId: key });
const exact = target.extend({ sourceId: key });
const choice = z.object({ id: key, name: z.string() });
const discovery = target.extend({ account: MeetingCalendarAccountSchema });
const hours = z
  .strictObject({ start: z.number().int().min(0).max(23), end: z.number().int().min(1).max(24) })
  .refine((h) => h.start < h.end);
const source = choice.extend({
  hours: hours.nullable(),
  paused: z.boolean(),
  failed: z.boolean(),
  revoked: z.boolean().optional(),
  everyMinutes: WatchInterval.nullable(),
});
const suggestion = z.object({
  id: key,
  sourceId: key,
  title: z.string(),
  expiresAt: z.number(),
  details: z.string(),
  sender: z.string().optional(),
  subject: z.string().optional(),
  overlapEnd: z.number().optional(),
  draft: z.string().optional(),
});
export type PrivateSuggestion = z.infer<typeof suggestion>;
export type SourceChoice = z.infer<typeof choice>;
const option = choice.extend({
  kind: z.enum(["inbox", "agenda", "bot"]),
  consent: z.object({ key, recipient: z.string(), model: z.string() }).optional(),
});
export type PersonalOption = z.infer<typeof option>;
const overview = z.object({
  sources: z.array(source),
  items: z.array(suggestion.omit({ details: true, draft: true, sender: true, subject: true })),
  alertsAvailable: z.boolean(),
  replaceRequired: z.boolean(),
});
export type ProactiveOverview = z.infer<typeof overview>;
export const SourceAction = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("alerts"), hours: hours.nullable() }),
  z.strictObject({ kind: z.literal("interval"), everyMinutes: WatchInterval }),
  z.strictObject({ kind: z.enum(["pause", "resume", "remove"]) }),
  z.strictObject({ kind: z.enum(["dismiss", "later"]), itemId: key }),
]);
export type SourceAction = z.infer<typeof SourceAction>;
export const proactiveRpc = {
  proactive: {
    list: oc.input(target).output(overview),
    options: oc.input(target).output(z.array(option)),
    enable: oc
      .input(
        target.extend({
          optionId: key,
          consentKey: key.optional(),
          everyMinutes: WatchInterval.optional(),
          replace: z.boolean().default(false),
        }),
      )
      .output(z.void()),
    open: oc.input(exact.extend({ itemId: key })).output(suggestion.nullable()),
    calendars: oc.input(discovery).output(z.array(choice)),
    connect: oc
      .input(
        discovery.extend({
          calendarId: key,
          everyMinutes: WatchInterval.optional(),
          replace: z.boolean().default(false),
        }),
      )
      .output(z.void()),
    change: oc.input(exact.extend({ action: SourceAction })).output(z.void()),
  },
};
