import * as z from "zod";
import { Id } from "../ids.js";

const SPACE_EVENT_TOPIC_EXAMPLE = "server.disk.measured";

const SPACE_EVENT_TOPIC_MIN_PARTS = 3;
const SPACE_EVENT_TOPIC_MAX_PARTS = 6;
const SPACE_EVENT_TOPIC_PART_MAX_LENGTH = 40;
const SPACE_EVENT_TOPIC_MAX_LENGTH =
  SPACE_EVENT_TOPIC_MAX_PARTS * (SPACE_EVENT_TOPIC_PART_MAX_LENGTH + 1) - 1;

/** Kept small because the data is copied into the prompt of every routine that hears it. */
export const SPACE_EVENT_DATA_DEFAULT_KB = 16;
export const SPACE_EVENT_DATA_CEILING_KB = 64;

/** Far fewer than bot messages allow, since one event can start many routines at each step. */
export const SPACE_EVENT_MAX_HOPS = 8;

const RESERVED_PREFIX = "rakazo";
const PART = new RegExp(`^[a-z0-9_]{1,${SPACE_EVENT_TOPIC_PART_MAX_LENGTH}}$`);

function spaceEventTopicIssue(topic: string): string | undefined {
  const parts = topic.split(".");
  const example = `, like ${SPACE_EVENT_TOPIC_EXAMPLE}`;
  if (parts.length < SPACE_EVENT_TOPIC_MIN_PARTS || parts.length > SPACE_EVENT_TOPIC_MAX_PARTS)
    return `A topic has ${SPACE_EVENT_TOPIC_MIN_PARTS} to ${SPACE_EVENT_TOPIC_MAX_PARTS} parts joined by dots${example}`;
  if (!parts.every((part) => PART.test(part)))
    return `Each part of a topic uses only a-z, 0-9 and _, up to ${SPACE_EVENT_TOPIC_PART_MAX_LENGTH} characters${example}`;
  return undefined;
}

export function spaceEventPrefixBase(name: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    // Runs are already one "_", so each end holds at most one and the trim stays linear.
    .replace(/^_|_$/g, "")
    .slice(0, SPACE_EVENT_TOPIC_PART_MAX_LENGTH - 4)
    .replace(/_$/, "");
  return base && base !== RESERVED_PREFIX ? base : "bot";
}

export const SpaceEventTopicSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(SPACE_EVENT_TOPIC_MAX_LENGTH)
  .superRefine((topic, ctx) => {
    const issue = spaceEventTopicIssue(topic);
    if (issue) ctx.addIssue({ code: "custom", message: issue });
  });

export const SpaceEventSourceSchema = z.object({
  botId: Id,
  name: z.string(),
  prefix: z.string().nullable(),
  topics: z.array(z.string()),
});
export type SpaceEventSource = z.infer<typeof SpaceEventSourceSchema>;

/** The filter a listener's trigger held, read when the event was delivered. */
const SpaceEventWhereSchema = z.record(z.string(), z.array(z.string())).nullable();

const SpaceEventListenerSchema = z.object({
  botId: Id,
  routineId: Id,
  where: SpaceEventWhereSchema,
});

export const SpaceEventDeliveriesSchema = z.object({
  fired: z.array(SpaceEventListenerSchema),
  /** Listeners whose filter this event did not pass. */
  asleep: z.array(SpaceEventListenerSchema),
});
export type SpaceEventDeliveries = z.infer<typeof SpaceEventDeliveriesSchema>;

const SpaceEventReceiverSchema = z.object({
  botId: Id,
  name: z.string(),
  fired: z.boolean(),
  routines: z.array(z.object({ id: Id, name: z.string(), where: SpaceEventWhereSchema })),
});
export type SpaceEventReceiver = z.infer<typeof SpaceEventReceiverSchema>;

export const SpaceEventDetailSchema = z.object({
  id: Id,
  event: z.string(),
  topic: z.string(),
  sender: z.object({ botId: Id, name: z.string() }),
  data: z.record(z.string(), z.unknown()),
  hop: z.number().int(),
  createdAt: z.string(),
  deliveredAt: z.string().nullable(),
  receivers: z.array(SpaceEventReceiverSchema),
});
export type SpaceEventDetail = z.infer<typeof SpaceEventDetailSchema>;
