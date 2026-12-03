import * as z from "zod";
import { TimeZoneSchema } from "../account/preferences.js";
import { Id, IsoDate, ThinkingLevelSchema } from "../ids.js";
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
  "Add a schedule, webhook, GitHub, message, email, or change trigger";

/** Whose authenticated mail starts an email routine: the bot owner, or anyone at the owner's domain. */
export const RoutineEmailSendersSchema = z.enum(["owner", "domain"]);
export type RoutineEmailSenders = z.infer<typeof RoutineEmailSendersSchema>;

export const ROUTINE_EVENT_CONTAINS_MAX = 10;
export const ROUTINE_EVENT_PHRASE_MAX_LENGTH = 200;
export const ROUTINE_EVENT_CONTAINS_NEEDS_EVENT =
  "Add a webhook, GitHub, message, or email trigger before limiting which events start it";

/** Words or phrases an event must contain, any one of them, to start the routine. Empty: every event. */
export const RoutineEventContainsSchema = z
  .array(z.string().trim().min(1).max(ROUTINE_EVENT_PHRASE_MAX_LENGTH))
  .max(ROUTINE_EVENT_CONTAINS_MAX);

export const RoutineSchema = z.object({
  id: Id,
  botId: Id,
  name: z.string(),
  prompt: z.string(),
  crons: z.array(z.string()),
  timezone: z.string(),
  active: z.boolean(),
  notify: z.boolean(),
  /** Runs as a turn in its chat instead of alongside it. Absent on older servers. */
  inChat: z.boolean().default(false),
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
  /** An event starts this routine only when it contains one of these. Absent on older servers. */
  eventContains: z.array(z.string()).default([]),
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
    eventContains: RoutineEventContainsSchema.default([]),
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
    if (
      value.eventContains.length > 0 &&
      !value.webhookEnabled &&
      !value.githubEnabled &&
      !value.messageProvider &&
      !value.emailSenders
    ) {
      ctx.addIssue({
        code: "custom",
        message: ROUTINE_EVENT_CONTAINS_NEEDS_EVENT,
        path: ["eventContains"],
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
