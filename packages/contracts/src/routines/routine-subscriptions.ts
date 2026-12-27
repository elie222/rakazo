import * as z from "zod";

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

export const ROUTINE_EVENT_WHERE_MAX = 8;
export const ROUTINE_EVENT_FIELD_MAX_LENGTH = 100;
export const ROUTINE_EVENT_FIELD_VALUES_MAX = 50;

/**
 * Named fields for email, chat, and Git. Webhook fields come from the body, and watch fields
 * come from the changed item or connected-app event.
 */
export const ROUTINE_EVENT_FIELDS: Partial<Record<RoutineEventTrigger, readonly string[]>> = {
  email: ["from", "subject", "reply", "authenticated", "attachments"],
  chat: ["from", "channel"],
  git: [
    "event",
    "action",
    "repository",
    "pull_request",
    "from",
    "branch",
    "workflow",
    "trigger",
    "result",
  ],
};

/**
 * Named fields that say who or where, matched as a whole value so `bob` never matches `bobby`. An
 * email's sender matches by its whole address or its whole domain.
 */
export const ROUTINE_EVENT_WHOLE_FIELDS: Partial<Record<RoutineEventTrigger, readonly string[]>> = {
  email: ["from"],
  chat: ["from", "channel"],
  git: [
    "event",
    "action",
    "repository",
    "pull_request",
    "from",
    "branch",
    "workflow",
    "trigger",
    "result",
  ],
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

export const ROUTINE_EVENT_DESCRIPTION_MAX_LENGTH = 500;

/**
 * Whether a model can check a trigger's events, or a connected app's, against the owner's
 * description: all but Git's and GitHub's.
 */
export const takesEventDescription = (source: string) => source !== "git" && source !== "github";

const GIT_DESCRIPTION_ERROR = "Git and GitHub events take no description";

/** Which events count, in the owner's own words. */
export const RoutineEventDescriptionSchema = z
  .string()
  .trim()
  .min(1)
  .max(ROUTINE_EVENT_DESCRIPTION_MAX_LENGTH);

/** What one trigger's events must have to start the routine; every part given must pass. */
export const RoutineEventFilterSchema = z
  .object({
    contains: RoutineEventContainsSchema.min(1).optional(),
    where: RoutineEventWhereSchema.refine((where) => Object.keys(where).length > 0).optional(),
    description: RoutineEventDescriptionSchema.optional(),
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
  })
  .refine((filters) => !filters.git?.description, {
    message: GIT_DESCRIPTION_ERROR,
    path: ["git", "description"],
  });
export type RoutineEventFilters = z.infer<typeof RoutineEventFiltersSchema>;

/** Maximum number of event subscriptions a single routine can carry. */
const ROUTINE_SUBSCRIPTIONS_MAX = 20;

const SPACE_EVENT_TOPIC_MAX_LENGTH = 100;
export const SPACE_EVENT_MAX_BYTES = 64 * 1024;
export const SpaceEventTopicSchema = z
  .string()
  .trim()
  .min(1)
  .max(SPACE_EVENT_TOPIC_MAX_LENGTH)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, "Use lowercase letters, numbers, dots, hyphens, or underscores");

const ROUTINE_SUBSCRIPTION_KINDS = ["webhook", "git", "email", "chat", "event", "app"] as const;
export type RoutineSubscriptionKind = (typeof ROUTINE_SUBSCRIPTION_KINDS)[number];

const AppTriggerSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9._-]+$/);

const AppTriggerEventSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9._-]+$/i);

const AppTriggerAccountIdSchema = z.string().trim().min(1).max(128);

const MessageProviderSchema = z
  .string()
  .min(1)
  .max(50)
  .regex(/^[a-z0-9._-]+$/i);

const SubscriptionContains = RoutineEventContainsSchema.min(1).optional();
const SubscriptionWhere = RoutineEventWhereSchema.refine(
  (where) => Object.keys(where).length > 0,
).optional();

function whereFieldsFor(kind: Exclude<RoutineSubscriptionKind, "event" | "app">) {
  const named = ROUTINE_EVENT_FIELDS[kind];
  if (!named) return SubscriptionWhere;
  return SubscriptionWhere.superRefine((where, ctx) => {
    if (!where) return;
    for (const field of Object.keys(where)) {
      if (!named.includes(field)) {
        ctx.addIssue({
          code: "custom",
          message: `A ${kind} event's fields are ${named.join(", ")}`,
          path: [field],
        });
      }
    }
  });
}

const APP_TRIGGER_CONFIG_MAX_KEYS = 20;
const APP_TRIGGER_CONFIG_MAX_BYTES = 8 * 1024;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** Deterministic, runtime-independent 128-bit hex digest of a trigger's config, or "" when empty. */
export function appTriggerConfigHash(config: Record<string, unknown> | undefined | null): string {
  if (!config) return "";
  const canonical = canonicalJson(config);
  if (canonical === "{}") return "";
  // Two independent 64-bit FNV-1a lanes (different seeds) -> 32-char hex key, safe for B-tree indexes.
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x84222325cbf29ce4n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < canonical.length; i++) {
    const c = BigInt(canonical.charCodeAt(i));
    h1 = ((h1 ^ c) * prime) & mask;
    h2 = ((h2 ^ (c + 0x9en)) * prime) & mask;
  }
  return `${h1.toString(16).padStart(16, "0")}${h2.toString(16).padStart(16, "0")}`;
}

export const AppTriggerConfigSchema = z
  .record(
    z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine((name) => name !== "__proto__", "Not a config key"),
    z.any(),
  )
  .refine((cfg) => Object.keys(cfg).length <= APP_TRIGGER_CONFIG_MAX_KEYS, {
    message: `Use at most ${APP_TRIGGER_CONFIG_MAX_KEYS} config fields`,
  })
  .refine((cfg) => canonicalJson(cfg).length <= APP_TRIGGER_CONFIG_MAX_BYTES, {
    message: `App trigger config must be at most ${APP_TRIGGER_CONFIG_MAX_BYTES} bytes`,
  });

export const AppTriggerRoutineSubscriptionSchema = z
  .object({
    kind: z.literal("app"),
    provider: AppTriggerSlugSchema,
    app: AppTriggerSlugSchema,
    event: AppTriggerEventSchema,
    accountId: AppTriggerAccountIdSchema,
    config: AppTriggerConfigSchema.optional(),
    contains: SubscriptionContains,
    where: SubscriptionWhere,
    description: RoutineEventDescriptionSchema.optional(),
  })
  .refine((sub) => !sub.description || takesEventDescription(sub.app), {
    message: GIT_DESCRIPTION_ERROR,
    path: ["description"],
  });

const RoutineSubscriptionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("webhook"),
    contains: SubscriptionContains,
    where: whereFieldsFor("webhook"),
    description: RoutineEventDescriptionSchema.optional(),
  }),
  z.object({
    kind: z.literal("git"),
    contains: SubscriptionContains,
    where: whereFieldsFor("git"),
  }),
  z.object({
    kind: z.literal("email"),
    senders: RoutineEmailSendersSchema,
    contains: SubscriptionContains,
    where: whereFieldsFor("email"),
    description: RoutineEventDescriptionSchema.optional(),
  }),
  z.object({
    kind: z.literal("chat"),
    provider: MessageProviderSchema,
    contains: SubscriptionContains,
    where: whereFieldsFor("chat"),
    description: RoutineEventDescriptionSchema.optional(),
  }),
  z.object({
    kind: z.literal("event"),
    topic: SpaceEventTopicSchema,
    contains: SubscriptionContains,
    where: SubscriptionWhere,
    description: RoutineEventDescriptionSchema.optional(),
  }),
  AppTriggerRoutineSubscriptionSchema,
]);
export type RoutineSubscription = z.infer<typeof RoutineSubscriptionSchema>;
export type AppTriggerRoutineSubscription = Extract<RoutineSubscription, { kind: "app" }>;

export const RoutineSubscriptionsSchema = z
  .array(RoutineSubscriptionSchema)
  .max(ROUTINE_SUBSCRIPTIONS_MAX)
  .superRefine((subscriptions, ctx) => {
    const seenKinds = new Set<RoutineSubscriptionKind>();
    const seenTopics = new Set<string>();
    const seenAppTriggers = new Set<string>();
    for (let i = 0; i < subscriptions.length; i++) {
      const sub = subscriptions[i]!;
      if (sub.kind === "event") {
        if (seenTopics.has(sub.topic)) {
          ctx.addIssue({
            code: "custom",
            message: `Duplicate event subscription for topic "${sub.topic}"`,
            path: [i, "topic"],
          });
        }
        seenTopics.add(sub.topic);
        continue;
      }
      if (sub.kind === "app") {
        const key = `${sub.provider}:${sub.app}:${sub.event}:${sub.accountId}:${appTriggerConfigHash(sub.config)}`;
        if (seenAppTriggers.has(key)) {
          ctx.addIssue({
            code: "custom",
            message: `Duplicate app trigger subscription for "${sub.app}.${sub.event}"`,
            path: [i, "event"],
          });
        }
        seenAppTriggers.add(key);
        continue;
      }
      if (seenKinds.has(sub.kind)) {
        ctx.addIssue({
          code: "custom",
          message: `A routine can have at most one ${sub.kind} subscription`,
          path: [i, "kind"],
        });
      }
      seenKinds.add(sub.kind);
    }
  });

function filterParts(filter: RoutineEventFilter | undefined): {
  contains?: string[];
  where?: RoutineEventWhere;
  description?: string;
} {
  if (!filter) return {};
  return {
    ...(filter.contains?.length ? { contains: filter.contains } : {}),
    ...(filter.where && Object.keys(filter.where).length > 0 ? { where: filter.where } : {}),
    ...(filter.description ? { description: filter.description } : {}),
  };
}

/**
 * Convert legacy per-source routine columns + `eventFilters` into canonical subscriptions.
 */
export function subscriptionsFromLegacyRoutine(input: {
  webhookEnabled: boolean;
  githubEnabled: boolean;
  messageProvider: string | null;
  emailSenders: RoutineEmailSenders | null;
  eventFilters?: RoutineEventFilters;
}): RoutineSubscription[] {
  const filters = input.eventFilters ?? {};
  const subscriptions: RoutineSubscription[] = [];
  if (input.webhookEnabled) {
    subscriptions.push({ kind: "webhook", ...filterParts(filters.webhook) });
  }
  if (input.githubEnabled) {
    subscriptions.push({ kind: "git", ...filterParts(filters.git) });
  }
  if (input.emailSenders) {
    subscriptions.push({
      kind: "email",
      senders: input.emailSenders,
      ...filterParts(filters.email),
    });
  }
  if (input.messageProvider) {
    subscriptions.push({
      kind: "chat",
      provider: input.messageProvider,
      ...filterParts(filters.chat),
    });
  }
  return subscriptions;
}

/** Compatibility view for clients and archives that use per-source fields. */
export function legacyRoutineFromSubscriptions(
  subscriptions: readonly RoutineSubscription[],
  watchFilter?: RoutineEventFilter,
): {
  webhookEnabled: boolean;
  githubEnabled: boolean;
  messageProvider: string | null;
  emailSenders: RoutineEmailSenders | null;
  eventFilters: RoutineEventFilters;
} {
  let webhookEnabled = false;
  let githubEnabled = false;
  let messageProvider: string | null = null;
  let emailSenders: RoutineEmailSenders | null = null;
  const eventFilters: RoutineEventFilters = {};

  for (const sub of subscriptions) {
    const filter = filterParts(sub);
    const hasFilter = Object.keys(filter).length > 0;
    switch (sub.kind) {
      case "webhook":
        webhookEnabled = true;
        if (hasFilter) eventFilters.webhook = filter;
        break;
      case "git":
        githubEnabled = true;
        if (hasFilter) eventFilters.git = filter;
        break;
      case "email":
        emailSenders = sub.senders;
        if (hasFilter) eventFilters.email = filter;
        break;
      case "chat":
        messageProvider = sub.provider;
        if (hasFilter) eventFilters.chat = filter;
        break;
      case "event":
      case "app":
        // Space events and external app triggers have no legacy column representation.
        break;
    }
  }
  const watch = filterParts(watchFilter);
  if (Object.keys(watch).length) eventFilters.watch = watch;

  return { webhookEnabled, githubEnabled, messageProvider, emailSenders, eventFilters };
}

export function isNonLegacySubscription(sub: RoutineSubscription): boolean {
  return sub.kind === "event" || sub.kind === "app";
}

export function hasNonLegacySubscriptions(
  subscriptions: readonly RoutineSubscription[] | null | undefined,
): boolean {
  return Boolean(subscriptions?.some(isNonLegacySubscription));
}

/** Translate an older client's partial edit without removing events it cannot express. */
export function patchLegacySubscriptions(
  stored: readonly RoutineSubscription[],
  patch: Partial<Parameters<typeof subscriptionsFromLegacyRoutine>[0]>,
): RoutineSubscription[] | undefined {
  if (
    patch.webhookEnabled === undefined &&
    patch.githubEnabled === undefined &&
    patch.emailSenders === undefined &&
    patch.messageProvider === undefined &&
    patch.eventFilters === undefined
  )
    return undefined;
  const before = legacyRoutineFromSubscriptions(stored);
  const messageProvider =
    patch.messageProvider === undefined ? before.messageProvider : patch.messageProvider;
  if (messageProvider !== before.messageProvider) delete before.eventFilters.chat;
  return [
    ...subscriptionsFromLegacyRoutine({
      webhookEnabled: patch.webhookEnabled ?? before.webhookEnabled,
      githubEnabled: patch.githubEnabled ?? before.githubEnabled,
      emailSenders: patch.emailSenders === undefined ? before.emailSenders : patch.emailSenders,
      messageProvider,
      eventFilters: patch.eventFilters ?? before.eventFilters,
    }),
    ...stored.filter(isNonLegacySubscription),
  ];
}

function hasRoutineSubscriptions(
  subscriptions: readonly RoutineSubscription[] | null | undefined,
): boolean {
  return Boolean(subscriptions && subscriptions.length > 0);
}

/** Whether a routine has at least one schedule, watch, or event subscription trigger. */
export function hasRoutineTriggers(input: {
  crons: readonly string[];
  subscriptions?: readonly RoutineSubscription[];
  webhookEnabled?: boolean;
  githubEnabled?: boolean;
  messageProvider?: string | null;
  emailSenders?: string | null;
  watch?: unknown;
}): boolean {
  const hasEvents =
    input.subscriptions !== undefined
      ? hasRoutineSubscriptions(input.subscriptions)
      : Boolean(
          input.webhookEnabled ||
            input.githubEnabled ||
            input.messageProvider ||
            input.emailSenders,
        );
  return input.crons.length > 0 || hasEvents || input.watch != null;
}
