import * as z from "zod";
import { TimeZoneSchema } from "../account/preferences.js";
import { Id, IsoDate, ThinkingLevelSchema } from "../ids.js";
import { SpaceEventTopicSchema } from "../spaces/space-events.js";
import { RoutineWatchSchema, RoutineWatchStateSchema } from "./routine-watch.js";

/**
 * A routine's model is optional, but provider and id only mean something together,
 * and a thinking level belongs to a model this routine actually names.
 */
export function routineModelIssues(
  value: {
    modelProvider?: string | null;
    modelId?: string | null;
    thinkingLevel?: string | null;
  },
  ctx: { addIssue: (issue: { code: "custom"; message: string; path: string[] }) => void },
) {
  const providerProvided = value.modelProvider !== undefined && value.modelProvider !== null;
  const modelProvided = value.modelId !== undefined && value.modelId !== null;
  if (providerProvided !== modelProvided) {
    ctx.addIssue({
      code: "custom",
      message: "Model provider and model id must both be set or both cleared",
      path: ["modelId"],
    });
    return;
  }
  if (value.thinkingLevel && !providerProvided) {
    ctx.addIssue({
      code: "custom",
      message: "Pick a model for this routine first",
      path: ["thinkingLevel"],
    });
  }
}

export const ROUTINE_MENTION_BATCH_MAX = 100;

export const ROUTINE_TRIGGER_REQUIRED =
  "Add a schedule, webhook, GitHub, message, email, event, or change trigger";

/** Whose authenticated mail starts an email routine: the bot owner, or anyone at the owner's domain. */
export const RoutineEmailSendersSchema = z.enum(["owner", "domain"]);
export type RoutineEmailSenders = z.infer<typeof RoutineEmailSendersSchema>;

export const ROUTINE_EVENT_CONTAINS_MAX = 10;
export const ROUTINE_EVENT_PHRASE_MAX_LENGTH = 200;

/** The triggers whose events a routine can narrow, each on its own. */
export const ROUTINE_EVENT_TRIGGERS = ["webhook", "git", "email", "chat", "watch"] as const;
export type RoutineEventTrigger = (typeof ROUTINE_EVENT_TRIGGERS)[number];

/** Words or phrases an event must contain, any one of them, to start the routine. */
export const RoutineEventContainsSchema = z
  .array(z.string().trim().min(1).max(ROUTINE_EVENT_PHRASE_MAX_LENGTH))
  .max(ROUTINE_EVENT_CONTAINS_MAX);

export const ROUTINE_EVENT_WHERE_MAX = 5;
export const ROUTINE_EVENT_FIELD_MAX_LENGTH = 100;
export const ROUTINE_EVENT_FIELD_VALUES_MAX = 50;

/**
 * Named fields for email, chat, and Git. Webhook fields come from the body, and watch fields
 * come from the changed item or connected-app event.
 */
export const ROUTINE_EVENT_FIELDS: Partial<Record<RoutineEventTrigger, readonly string[]>> = {
  email: ["from", "subject", "reply", "authenticated", "attachments"],
  chat: ["from", "channel"],
  git: ["action", "repository", "pull_request", "from", "branch", "result"],
};

/**
 * Named fields that say who or where, matched as a whole value so `bob` never matches `bobby`. An
 * email's sender matches by its whole address or its whole domain.
 */
export const ROUTINE_EVENT_WHOLE_FIELDS: Partial<Record<RoutineEventTrigger, readonly string[]>> = {
  email: ["from"],
  chat: ["from", "channel"],
  git: ["action", "repository", "pull_request", "from", "branch", "result"],
};

/**
 * Fields an event must have, each matching one of its values, whatever its capitals: a whole
 * value for the fields `ROUTINE_EVENT_WHOLE_FIELDS` names, any other text that contains one, or a
 * number or yes/no that equals one.
 */
export const RoutineEventWhereSchema = z
  .record(
    z
      .string()
      .trim()
      .min(1)
      .max(ROUTINE_EVENT_FIELD_MAX_LENGTH)
      .refine((name) => name !== "__proto__", "Not a field name"),
    z
      .array(z.string().trim().min(1).max(ROUTINE_EVENT_PHRASE_MAX_LENGTH))
      .min(1)
      .max(ROUTINE_EVENT_FIELD_VALUES_MAX),
  )
  .refine((where) => Object.keys(where).length <= ROUTINE_EVENT_WHERE_MAX, {
    message: `Use at most ${ROUTINE_EVENT_WHERE_MAX} fields`,
  });
export type RoutineEventWhere = z.infer<typeof RoutineEventWhereSchema>;

/** How many agent events one routine listens for, each with its own condition. */
export const ROUTINE_SPACE_EVENTS_MAX = 10;

/**
 * An event an agent in the Space sends that starts the routine: the agent, one of its topics, and
 * fields its data must have. Only events from agents of the routine's owner reach it.
 */
const RoutineSpaceEventSchema = z.object({
  botId: Id,
  topic: SpaceEventTopicSchema,
  where: RoutineEventWhereSchema.refine((where) => Object.keys(where).length > 0).optional(),
});
export type RoutineSpaceEvent = z.infer<typeof RoutineSpaceEventSchema>;

export const RoutineSpaceEventsSchema = z
  .array(RoutineSpaceEventSchema)
  .max(ROUTINE_SPACE_EVENTS_MAX)
  .refine(
    (events) =>
      new Set(events.map((event) => `${event.botId} ${event.topic}`)).size === events.length,
    "Listen for each event once",
  );

/** What one trigger's events must have to start the routine; every part given must pass. */
export const RoutineEventFilterSchema = z
  .object({
    contains: RoutineEventContainsSchema.min(1).optional(),
    where: RoutineEventWhereSchema.refine((where) => Object.keys(where).length > 0).optional(),
  })
  .refine((filter) => Object.values(filter).some(Boolean), "Give a condition");
export type RoutineEventFilter = z.infer<typeof RoutineEventFilterSchema>;

/** Conditions by trigger. A trigger without one starts on every event it receives. */
export const RoutineEventFiltersSchema = z
  .partialRecord(z.enum(ROUTINE_EVENT_TRIGGERS), RoutineEventFilterSchema)
  .superRefine((filters, ctx) => {
    for (const trigger of ROUTINE_EVENT_TRIGGERS) {
      const named = ROUTINE_EVENT_FIELDS[trigger];
      for (const field of Object.keys(filters[trigger]?.where ?? {})) {
        if (named && !named.includes(field)) {
          ctx.addIssue({
            code: "custom",
            message: `A ${trigger} event's fields are ${named.join(", ")}`,
            path: [trigger, "where", field],
          });
        }
      }
    }
  });
export type RoutineEventFilters = z.infer<typeof RoutineEventFiltersSchema>;

export const ROUTINE_EVENT_FILTER_NEEDS_TRIGGER =
  "Add this trigger before limiting which of its events start the routine";
export const ROUTINE_EVENT_FILTER_NEEDS_TRACK =
  "Track the fields of the watched items before limiting which changes start the routine";

/**
 * Whether a change trigger can be narrowed: a connected-app event, or a tool or command whose
 * tracked items are compared one by one. A file or HTTPS check only knows that something changed.
 */
export function routineWatchNarrowable(
  watch: { kind: string; track?: readonly string[] | undefined } | null | undefined,
): boolean {
  return (
    watch?.kind === "mcp" ||
    ((watch?.kind === "tool" || watch?.kind === "command") && Boolean(watch.track?.length))
  );
}

/** Whether a routine has each trigger a condition can narrow. */
export function routineEventTriggers(triggers: {
  webhookEnabled: boolean;
  githubEnabled: boolean;
  messageProvider: string | null;
  emailSenders: string | null;
  watch?: Parameters<typeof routineWatchNarrowable>[0];
}): Record<RoutineEventTrigger, boolean> {
  return {
    webhook: triggers.webhookEnabled,
    git: triggers.githubEnabled,
    email: Boolean(triggers.emailSenders),
    chat: Boolean(triggers.messageProvider),
    watch: routineWatchNarrowable(triggers.watch),
  };
}

export function filtersForActiveTriggers(
  filters: RoutineEventFilters,
  has: Record<RoutineEventTrigger, boolean>,
): RoutineEventFilters {
  return Object.fromEntries(
    ROUTINE_EVENT_TRIGGERS.flatMap((trigger) => {
      const filter = has[trigger] ? filters[trigger] : undefined;
      return filter ? [[trigger, filter]] : [];
    }),
  );
}

/** The first condition a routine with these triggers cannot carry, and why. */
export function routineEventFiltersIssue(
  filters: RoutineEventFilters,
  triggers: Parameters<typeof routineEventTriggers>[0],
): { trigger: RoutineEventTrigger; message: string } | undefined {
  const has = routineEventTriggers(triggers);
  for (const trigger of ROUTINE_EVENT_TRIGGERS) {
    if (filters[trigger] && !has[trigger]) {
      const message =
        trigger === "watch" && triggers.watch
          ? ROUTINE_EVENT_FILTER_NEEDS_TRACK
          : ROUTINE_EVENT_FILTER_NEEDS_TRIGGER;
      return { trigger, message };
    }
  }
  return undefined;
}

export const RoutineSchema = z.object({
  id: Id,
  botId: Id,
  name: z.string(),
  prompt: z.string(),
  crons: z.array(z.string()),
  timezone: z.string(),
  active: z.boolean(),
  /** The current active run when requested by the routine list. */
  activeRunId: Id.optional(),
  notify: z.boolean(),
  /** Runs as a turn in its chat instead of alongside it. Absent on older servers. */
  inChat: z.boolean().default(false),
  rememberItems: z.boolean().optional(),
  webhookEnabled: z.boolean(),
  githubEnabled: z.boolean(),
  messageProvider: z
    .string()
    .min(1)
    .max(50)
    .regex(/^[a-z0-9._-]+$/i)
    .nullable(),
  /** Null unless mail to the bot's address starts this routine. Absent on older servers. */
  emailSenders: RoutineEmailSendersSchema.nullable().default(null),
  /** Which events of each trigger start this routine. Absent on older servers. */
  eventFilters: RoutineEventFiltersSchema.default({}),
  /** Agent events that start this routine. Absent on older servers. */
  spaceEvents: z.array(RoutineSpaceEventSchema).optional(),
  /** Null runs this routine on its bot's model. */
  modelProvider: z.string().nullable(),
  modelId: z.string().nullable(),
  thinkingLevel: ThinkingLevelSchema.nullable(),
  /** Null unless the routine starts when something changes. */
  watch: RoutineWatchSchema.nullable(),
  watchState: RoutineWatchStateSchema.nullable(),
  lastRunAt: z.string().nullable(),
  nextRunAt: z.string().nullable(),
  endsAt: z.string().nullable().default(null),
  /** Computed by the server; absent on older servers. Not a worker-health diagnosis. */
  scheduleDelayed: z.boolean().optional(),
  createdAt: z.string(),
  /**
   * False for another member's routine: only its owner changes it, while others may still turn it
   * on or off, run it, copy it or delete it. Absent from servers where any member could change it.
   */
  editable: z.boolean().optional(),
  /**
   * Whether the viewer created the routine's bot and may enable its creator-only inbound triggers
   * (webhook, GitHub, email) when copying or editing routines. Absent from older servers.
   */
  canUseInboundTriggers: z.boolean().optional(),
  /**
   * Whose accounts and approval rules its runs use: that member's display name and whether it is
   * the viewer, never an id. Null when that member is no longer in the Space; absent on older servers.
   */
  runsAs: z.object({ name: z.string(), isViewer: z.boolean() }).nullable().optional(),
  /**
   * Whether its runs may use the viewer's own paired computer. Present only when the viewer owns
   * the routine and its bot and has a computer paired, so only they see the switch.
   */
  useComputer: z.boolean().optional(),
});
export type Routine = z.infer<typeof RoutineSchema>;

export const ROUTINE_NAME_MAX_LENGTH = 80;

export const CreateRoutineInput = z
  .object({
    botId: Id,
    name: z.string().min(1).max(ROUTINE_NAME_MAX_LENGTH),
    prompt: z.string().min(1),
    crons: z.array(z.string().min(1)).default([]),
    timezone: TimeZoneSchema.default("UTC"),
    notify: z.boolean().default(true),
    inChat: z.boolean().default(false),
    rememberItems: z.boolean().optional(),
    active: z.boolean().default(false),
    webhookEnabled: z.boolean().default(false),
    githubEnabled: z.boolean().default(false),
    messageProvider: z
      .string()
      .min(1)
      .max(50)
      .regex(/^[a-z0-9._-]+$/i)
      .nullable()
      .default(null),
    emailSenders: RoutineEmailSendersSchema.nullable().default(null),
    eventFilters: RoutineEventFiltersSchema.default({}),
    spaceEvents: RoutineSpaceEventsSchema.default([]),
    modelProvider: z.string().trim().min(1).max(80).nullable().default(null),
    modelId: z.string().trim().min(1).max(200).nullable().default(null),
    thinkingLevel: ThinkingLevelSchema.nullable().default(null),
    watch: RoutineWatchSchema.nullable().default(null),
    endsAt: IsoDate.nullable().default(null),
  })
  .superRefine((value, ctx) => {
    routineModelIssues(value, ctx);
    if (
      value.crons.length === 0 &&
      !value.webhookEnabled &&
      !value.githubEnabled &&
      !value.messageProvider &&
      !value.emailSenders &&
      value.spaceEvents.length === 0 &&
      !value.watch
    ) {
      ctx.addIssue({
        code: "custom",
        message: ROUTINE_TRIGGER_REQUIRED,
        path: ["crons"],
      });
    }
    if (value.watch && value.crons.length > 0) {
      ctx.addIssue({
        code: "custom",
        message: "A change trigger checks on its own interval; remove the schedule",
        path: ["watch"],
      });
    }
    const filterIssue = routineEventFiltersIssue(value.eventFilters, value);
    if (filterIssue) {
      ctx.addIssue({
        code: "custom",
        message: filterIssue.message,
        path: ["eventFilters", filterIssue.trigger],
      });
    }
  });
export type CreateRoutineInput = z.infer<typeof CreateRoutineInput>;

/** Where a sender posts to start a bot's routines: its webhook, or its Git events. */
export function botInboundPath(botId: string, kind: "webhook" | "github"): string {
  return `/api/v1/bots/${botId}/${kind}`;
}

/** The full address a sender posts to: `origin` is the published inbound origin, else the app's own. */
export function botInboundUrl(origin: string, botId: string, kind: "webhook" | "github"): string {
  const base = origin.endsWith("/") ? origin.slice(0, -1) : origin;
  return `${base}${botInboundPath(botId, kind)}`;
}
