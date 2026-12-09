import * as z from "zod";
import { Id } from "../ids.js";

const SPACE_EVENT_TOPIC_EXAMPLE = "beta.disk.measured";

const SPACE_EVENT_TOPIC_MIN_PARTS = 3;
const SPACE_EVENT_TOPIC_MAX_PARTS = 6;
const SPACE_EVENT_TOPIC_PART_MAX_LENGTH = 40;
const SPACE_EVENT_TOPIC_MAX_LENGTH =
  SPACE_EVENT_TOPIC_MAX_PARTS * (SPACE_EVENT_TOPIC_PART_MAX_LENGTH + 1) - 1;

/** Every listener's prompt carries the data. */
export const SPACE_EVENT_DATA_DEFAULT_KB = 16;
export const SPACE_EVENT_DATA_CEILING_KB = 64;

/** Far fewer than bot messages allow, since one event can start many routines at each step. */
export const SPACE_EVENT_MAX_HOPS = 8;

const RESERVED_NAMESPACE = "rakazo";
const PART = new RegExp(`^[a-z0-9_]{1,${SPACE_EVENT_TOPIC_PART_MAX_LENGTH}}$`);

function spaceEventTopicIssue(topic: string): string | undefined {
  const parts = topic.split(".");
  const example = `, like ${SPACE_EVENT_TOPIC_EXAMPLE}`;
  if (parts.length < SPACE_EVENT_TOPIC_MIN_PARTS || parts.length > SPACE_EVENT_TOPIC_MAX_PARTS)
    return `A topic has ${SPACE_EVENT_TOPIC_MIN_PARTS} to ${SPACE_EVENT_TOPIC_MAX_PARTS} parts joined by dots${example}`;
  if (!parts.every((part) => PART.test(part)))
    return `Each part of a topic uses only a-z, 0-9 and _, up to ${SPACE_EVENT_TOPIC_PART_MAX_LENGTH} characters${example}`;
  if (parts[0] === RESERVED_NAMESPACE) return "Topics starting with rakazo. are reserved";
  return undefined;
}

export function spaceEventPrefixBase(name: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, SPACE_EVENT_TOPIC_PART_MAX_LENGTH - 4)
    .replace(/_+$/, "");
  return base && base !== RESERVED_NAMESPACE ? base : "agent";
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
