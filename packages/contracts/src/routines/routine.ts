import * as z from "zod";
import { TimeZoneSchema } from "../account/preferences.js";
import { Id, IsoDate, ThinkingLevelSchema } from "../ids.js";
import type { RoutineEventFilters, RoutineEventTrigger } from "./routine-subscriptions.js";
import {
  hasRoutineTriggers,
  ROUTINE_EVENT_TRIGGERS,
  RoutineEmailSendersSchema,
  RoutineEventFilterSchema,
  RoutineEventFiltersSchema,
  RoutineSubscriptionsSchema,
} from "./routine-subscriptions.js";
import { RoutineWatchSchema, RoutineWatchStateSchema } from "./routine-watch.js";

export type {
  RoutineEmailSenders,
  RoutineEventFilter,
  RoutineEventFilters,
  RoutineEventTrigger,
  RoutineEventWhere,
} from "./routine-subscriptions.js";
export {
  ROUTINE_EVENT_CONTAINS_MAX,
  ROUTINE_EVENT_FIELD_MAX_LENGTH,
  ROUTINE_EVENT_FIELD_VALUES_MAX,
  ROUTINE_EVENT_FIELDS,
  ROUTINE_EVENT_PHRASE_MAX_LENGTH,
  ROUTINE_EVENT_TRIGGERS,
  ROUTINE_EVENT_WHERE_MAX,
  ROUTINE_EVENT_WHOLE_FIELDS,
  RoutineEmailSendersSchema,
  RoutineEventContainsSchema,
  RoutineEventFilterSchema,
  RoutineEventFiltersSchema,
  RoutineEventWhereSchema,
} from "./routine-subscriptions.js";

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
  "Add a schedule, webhook, GitHub, message, email, or change trigger";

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

/** A watch owns its filter. Older clients still exchange eventFilters.watch. */
export const RoutineWatchSettingsSchema = RoutineWatchSchema.and(
  z.object({
    filter: RoutineEventFilterSchema.nullable().optional(),
  }),
).refine((watch) => !watch.filter || routineWatchNarrowable(watch), {
  message: ROUTINE_EVENT_FILTER_NEEDS_TRACK,
  path: ["filter"],
});

/** Bound the number of group locks and writes in one terminal transaction. */
export const ROUTINE_DELIVERY_GROUP_MAX = 20;

/** Selecting a group explicitly shares the final text with the whole Space. */
export const RoutineDeliverySchema = z
  .object({
    originalChat: z.boolean(),
    groupIds: z.array(Id).max(ROUTINE_DELIVERY_GROUP_MAX),
  })
  .refine(({ originalChat, groupIds }) => originalChat || groupIds.length > 0, {
    message: "Select at least one chat.",
  })
  .refine(({ groupIds }) => new Set(groupIds).size === groupIds.length, {
    message: "Select each group only once.",
  });
export type RoutineDelivery = z.infer<typeof RoutineDeliverySchema>;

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
  sendToMessagingApp: z.boolean().optional(),
  originalThreadId: Id.optional(),
  resultDelivery: RoutineDeliverySchema.optional(),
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
  /** Canonical event subscriptions for this routine. Absent on older servers. */
  subscriptions: RoutineSubscriptionsSchema.optional(),
  /** Null runs this routine on its bot's model. */
  modelProvider: z.string().nullable(),
  modelId: z.string().nullable(),
  thinkingLevel: ThinkingLevelSchema.nullable(),
  /** Null unless the routine starts when something changes. */
  watch: RoutineWatchSettingsSchema.nullable(),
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
    sendToMessagingApp: z.boolean().optional(),
    resultDelivery: RoutineDeliverySchema.optional(),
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
    /** Canonical event subscriptions. When supplied, takes precedence over legacy trigger fields. */
    subscriptions: RoutineSubscriptionsSchema.optional(),
    modelProvider: z.string().trim().min(1).max(80).nullable().default(null),
    modelId: z.string().trim().min(1).max(200).nullable().default(null),
    thinkingLevel: ThinkingLevelSchema.nullable().default(null),
    watch: RoutineWatchSettingsSchema.nullable().default(null),
    endsAt: IsoDate.nullable().default(null),
  })
  .superRefine((value, ctx) => {
    routineModelIssues(value, ctx);
    if (!hasRoutineTriggers(value)) {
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
    const filterIssue =
      value.subscriptions === undefined
        ? routineEventFiltersIssue(value.eventFilters, value)
        : routineEventFiltersIssue(
            value.eventFilters.watch ? { watch: value.eventFilters.watch } : {},
            {
              webhookEnabled: false,
              githubEnabled: false,
              messageProvider: null,
              emailSenders: null,
              watch: value.watch,
            },
          );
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
