import { randomBytes } from "node:crypto";
import type { AdapterContext, ProductAnalytics, SecretStore } from "@rakazo/adapter-kit";
import type {
  AnalyticsEvent,
  RoutineEmailSenders,
  RoutineEventFilter,
  RoutineEventFilters,
  RoutineEventTrigger,
  RoutineEventWhere,
  RoutineSubscription,
  RoutineWatch,
} from "@rakazo/contracts";
import {
  AppTriggerRoutineSubscriptionSchema,
  appTriggerConfigHash,
  ROUTINE_EVENT_CONTAINS_MAX,
  ROUTINE_EVENT_DESCRIPTION_MAX_LENGTH,
  ROUTINE_EVENT_FIELD_VALUES_MAX,
  ROUTINE_EVENT_FIELDS,
  ROUTINE_EVENT_PHRASE_MAX_LENGTH,
  ROUTINE_EVENT_WHERE_MAX,
  RoutineEmailSendersSchema,
  RoutineEventContainsSchema,
  RoutineEventDescriptionSchema,
  RoutineEventFilterSchema,
  RoutineEventWhereSchema,
  RoutineSubscriptionsSchema,
  RoutineWatchSchema,
  routineWatchNarrowable,
  SpaceEventTopicSchema,
  takesEventDescription,
} from "@rakazo/contracts";
import type { DescribedRoutine, RoutineEvent } from "@rakazo/core";
import {
  messagingProviderName,
  messagingProviderNamed,
  quotedEventPhrases,
  routinesMatchingSubscription,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { JsonColumnMismatchError, readJsonColumn, reportJsonColumnOnce } from "@rakazo/db";
import { persistPreparedSecret } from "../secrets/secret-persistence.js";

type RoutineCreated = Extract<AnalyticsEvent, { name: "routine_created" }>;

/** Report a new routine by what starts it first. */
export function captureRoutineCreated(
  analytics: ProductAnalytics | undefined,
  userId: string,
  row: {
    subscriptions: unknown;
    watch: unknown;
    crons: string[];
  },
  origin: RoutineCreated["origin"],
): void {
  if (!analytics) return;
  const kinds = new Set(RoutineSubscriptionsSchema.parse(row.subscriptions).map((sub) => sub.kind));
  const triggerKind: RoutineCreated["triggerKind"] = kinds.has("webhook")
    ? "webhook"
    : kinds.has("git")
      ? "github"
      : kinds.has("email")
        ? "email"
        : row.watch
          ? "watch"
          : kinds.has("chat")
            ? "message"
            : row.crons.length > 0
              ? "schedule"
              : "manual";
  analytics.capture(userId, { name: "routine_created", triggerKind, origin });
}

export const EMAIL_NOT_RECEIVED = "This server doesn't receive email.";

type SpaceEventSub = Extract<RoutineSubscription, { kind: "event" }>;
type AppEventSub = Extract<RoutineSubscription, { kind: "app" }>;

export type RoutineEvents = RoutineSubscription[];
export const NO_ROUTINE_EVENTS: RoutineEvents = [];

export function storedRoutineEvents(row: { id: string; subscriptions: unknown }): RoutineEvents {
  return readJsonColumn(
    RoutineSubscriptionsSchema,
    row.subscriptions,
    { table: "routines", column: "subscriptions", id: row.id },
    "reject",
  );
}

export function storedWatchFilter(row: { id: string; watch: unknown }) {
  const watch = row.watch;
  if (!watch || typeof watch !== "object" || !("filter" in watch) || watch.filter == null)
    return undefined;
  return readJsonColumn(
    RoutineEventFilterSchema,
    watch.filter,
    { table: "routines", column: "watch", id: row.id },
    "reject",
  );
}

export function hasRoutineEvents(events: RoutineEvents) {
  return events.length > 0;
}

/** Bad storage must never turn a restricted subscription into a catch-all. */
export function storedRoutinesStartedBy<T extends { id: string; subscriptions: unknown }>(
  rows: readonly T[],
  trigger: Exclude<RoutineEventTrigger, "watch">,
  event: RoutineEvent,
  max?: number,
): DescribedRoutine<T>[] {
  function* readable() {
    for (const row of rows) {
      try {
        yield { row, subscriptions: storedRoutineEvents(row) };
      } catch (error) {
        if (!(error instanceof JsonColumnMismatchError)) throw error;
        reportJsonColumnOnce(
          "A routine's subscriptions cannot be read; it starts on none",
          error.row,
        );
      }
    }
  }
  return routinesMatchingSubscription(readable(), trigger, event, max).map(
    ({ row, description }) => ({ ...row, description }),
  );
}

/** A trigger as a bot reads and writes it: bare, or an object with its condition beside it. */
function withFilter<K extends string>(
  value: unknown,
  key: K | undefined,
  filter: RoutineEventFilter | undefined,
) {
  if (!filter) return value;
  return { ...(key ? { [key]: value } : {}), ...filter };
}

/** The condition a subscription holds beside what it subscribes to. */
function storedCondition({ contains, where, description }: RoutineEventFilter) {
  if (!contains && !where && !description) return undefined;
  return {
    ...(contains ? { contains } : {}),
    ...(where ? { where } : {}),
    ...(description ? { description } : {}),
  };
}

function formatSpaceEventView(events: SpaceEventSub[]) {
  const formatted = events.map((sub) => withFilter(sub.topic, "topic", storedCondition(sub)));
  return formatted.length === 1 ? formatted[0] : formatted;
}

function formatAppEventView(apps: AppEventSub[]) {
  const formatted = apps.map(({ kind: _kind, ...app }) => app);
  return formatted.length === 1 ? formatted[0] : formatted;
}

/** A routine's events as a bot reads and writes them (`on`); absent ones are left out. */
export function routineEventsView(events: RoutineEvents) {
  const on: Record<string, unknown> = {};
  const topics: SpaceEventSub[] = [];
  const apps: AppEventSub[] = [];
  for (const sub of events) {
    if (sub.kind === "event") {
      topics.push(sub);
      continue;
    }
    if (sub.kind === "app") {
      apps.push(sub);
      continue;
    }
    const filter = storedCondition(sub);
    if (sub.kind === "email") on.email = withFilter(sub.senders, "senders", filter);
    else if (sub.kind === "chat")
      on.chat = withFilter(messagingProviderName(sub.provider), "app", filter);
    else on[sub.kind] = withFilter(true, undefined, filter);
  }
  if (topics.length) on.event = formatSpaceEventView(topics);
  if (apps.length) on.app = formatAppEventView(apps);
  return on;
}

export function routineTriggerListView(row: {
  id: string;
  watch: unknown;
  subscriptions: unknown;
}) {
  const watched = RoutineWatchSchema.safeParse(row.watch).data;
  const watch = watched ? { watch: watched } : {};
  try {
    const events = storedRoutineEvents(row);
    const filter = storedWatchFilter(row);

    return {
      ...(watched ? { watch: { ...watched, ...filter } } : watch),
      ...(events.length ? { on: routineEventsView(events) } : {}),
    };
  } catch (error) {
    if (!(error instanceof JsonColumnMismatchError)) throw error;
    reportJsonColumnOnce("A routine's event conditions cannot be read", error.row);
    return { ...watch, eventFilterError: "The routine's event conditions cannot be read." };
  }
}

/** A routine's events (`routineEventsView`) in words, for a card the owner approves. */
export function routineEventsInWords(on: ReturnType<typeof routineEventsView>): string {
  return Object.entries(on)
    .map(([key, value]) => {
      if (typeof value !== "object" || value === null) {
        return value === true ? key : `${key} ${value}`;
      }
      const { contains, where, description, ...named } = value as RoutineEventFilter &
        Record<string, unknown>;
      const source = Object.values(named).find((item) => typeof item === "string");
      const conditions = [
        ...(contains ? [`it contains ${quotedEventPhrases(contains, "en")}`] : []),
        ...Object.entries(where ?? {}).map(
          ([field, values]) => `${field} has ${quotedEventPhrases(values, "en")}`,
        ),
        ...(description ? [`it fits ${quotedEventPhrases([description], "en")}`] : []),
      ];
      return `${key}${source ? ` ${source}` : ""}${
        conditions.length ? ` only when ${conditions.join(" and ")}` : ""
      }`;
    })
    .join(", ");
}

/** An email trigger needs a server that receives mail and a bot with an address. */
export async function emailTriggerError(
  prisma: PrismaClient,
  domain: string | undefined,
  botId: string,
): Promise<string | undefined> {
  if (!domain) return EMAIL_NOT_RECEIVED;
  const row = await prisma.botEmailAddress.findUnique({
    where: { botId },
    select: { botId: true },
  });
  return row ? undefined : "Choose an email address for this bot first.";
}

/** A bot's `on` argument before the bot's own connections are checked. */
type ToolEvents = {
  webhook: boolean;
  git: boolean;
  chat: string | null;
  email: RoutineEmailSenders | null;
  filters: RoutineEventFilters;
  spaceEvents?: SpaceEventSub[];
  appEvents?: AppEventSub[];
};

const CONTAINS_ERROR = `contains is up to ${ROUTINE_EVENT_CONTAINS_MAX} words or phrases, each at most ${ROUTINE_EVENT_PHRASE_MAX_LENGTH} characters.`;

const WHERE_ERROR = `where is up to ${ROUTINE_EVENT_WHERE_MAX} fields, each with up to ${ROUTINE_EVENT_FIELD_VALUES_MAX} values, like {"subject":["invoice"]}.`;

const DESCRIPTION_ERROR = `description is text of at most ${ROUTINE_EVENT_DESCRIPTION_MAX_LENGTH} characters.`;

/** Words or values as a tool gives them: one or a list, trimmed, without blanks or repeats. */
function toolPhrases(value: unknown): string[] | undefined {
  if (value === undefined || value === null || value === "") return [];
  const items = Array.isArray(value) ? value : [value];
  if (items.some((item) => !["string", "number", "boolean"].includes(typeof item))) {
    return undefined;
  }
  return [...new Set(items.map((item) => String(item).trim()).filter(Boolean))];
}

/** A tool's `contains` as the routine stores it: words, never numbers or yes/no. */
function toolEventContains(value: unknown): string[] | undefined {
  if (value === undefined || value === null || value === "") return [];
  const items = typeof value === "string" ? [value] : value;
  if (!Array.isArray(items) || items.some((item) => typeof item !== "string")) return undefined;
  return RoutineEventContainsSchema.safeParse(toolPhrases(items)).data;
}

/** A tool's `where` as the routine stores it: names and values trimmed, blank fields left out. */
function toolEventWhere(value: unknown): RoutineEventWhere | undefined {
  if (value === undefined || value === null || value === "") return {};
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  // A Map, so a field named like an object's own members (`constructor`) is just a field.
  const fields = new Map<string, string[]>();
  for (const [key, values] of Object.entries(value)) {
    const accepted = toolPhrases(values);
    if (!accepted) return undefined;
    const name = key.trim();
    // The schema never sees this name: a record drops it, which would leave the trigger open.
    if (name === "__proto__") return undefined;
    if (name && accepted.length)
      fields.set(name, [...new Set([...(fields.get(name) ?? []), ...accepted])]);
  }
  return RoutineEventWhereSchema.safeParse(Object.fromEntries(fields)).data;
}

/**
 * One trigger in a tool's `on`: its bare value, or an object holding that value under `key` (none
 * for a trigger that is just on) and its condition. A condition that asks nothing is none.
 */
function toolTrigger(
  value: unknown,
  name: RoutineEventTrigger,
  key: string | undefined,
): { value: unknown; filter?: RoutineEventFilter } | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { value };
  const fields = value as Record<string, unknown>;
  const conditions = takesEventDescription(name)
    ? ["contains", "where", "description"]
    : ["contains", "where"];
  const unknown = Object.keys(fields).find((field) => field !== key && !conditions.includes(field));
  if (unknown) {
    return {
      error: `on.${name} takes ${key ? `${key}, ` : ""}${conditions.join(" and ")}, not ${unknown}.`,
    };
  }
  if (key && (fields[key] === undefined || fields[key] === null || fields[key] === "")) {
    return { error: `on.${name} needs ${key} beside its condition.` };
  }
  const read = toolCondition(fields, name, `on.${name}`);
  return "error" in read ? read : { value: key ? fields[key] : true, ...read };
}

/** What narrows a tool's trigger object, as `name`'s stored condition. */
function toolCondition(
  fields: Record<string, unknown>,
  name: RoutineEventTrigger,
  label: string,
): { filter?: RoutineEventFilter } | { error: string } {
  const contains = toolEventContains(fields.contains);
  if (!contains) return { error: `${label}.${CONTAINS_ERROR}` };
  const where = toolEventWhere(fields.where);
  if (!where) return { error: `${label}.${WHERE_ERROR}` };
  const named = ROUTINE_EVENT_FIELDS[name];
  const field = named && Object.keys(where).find((item) => !named.includes(item));
  if (field) return { error: `${label}.where takes ${named.join(", ")}, not ${field}.` };
  const blank = typeof fields.description === "string" && !fields.description.trim();
  const description = RoutineEventDescriptionSchema.nullish().safeParse(
    blank ? null : fields.description,
  );
  if (!description.success) return { error: `${label}.${DESCRIPTION_ERROR}` };
  const filter = {
    ...(contains.length ? { contains } : {}),
    ...(Object.keys(where).length ? { where } : {}),
    ...(description.data ? { description: description.data } : {}),
  };
  return Object.keys(filter).length ? { filter } : {};
}

export function toolWatchFilter(raw: unknown, watch: RoutineWatch) {
  const read = toolCondition(raw as Record<string, unknown>, "watch", "watch");
  if ("error" in read) return read;
  if (read.filter && !routineWatchNarrowable(watch)) {
    return {
      error:
        "watch.contains, watch.where and watch.description need a tool or command watch with track.",
    };
  }
  return read;
}

/** Read a tool's `on` object (or its JSON text); blank fields count as absent. */
export function toolEventsFromArg(
  value: unknown,
): { ok: true; on: ToolEvents } | { error: string } {
  let raw = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return { error: 'on must be an object like {"webhook":true}.' };
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: 'on must be an object like {"webhook":true}.' };
  }
  const given = raw as Record<string, unknown>;
  const unknown = Object.keys(given).filter(
    (key) => !["webhook", "git", "chat", "email", "event", "app"].includes(key),
  );
  if (unknown.length)
    return { error: `on takes webhook, git, chat, email, event or app, not ${unknown[0]}.` };
  const filters: RoutineEventFilters = {};
  const fields: Record<string, unknown> = {};
  for (const [name, key] of [
    ["webhook", undefined],
    ["git", undefined],
    ["chat", "app"],
    ["email", "senders"],
  ] as const) {
    const read = toolTrigger(given[name], name, key);
    if ("error" in read) return read;
    fields[name] = read.value;
    if (read.filter) filters[name] = read.filter;
  }
  const spaceEvents: SpaceEventSub[] = [];
  if (given.event !== undefined && given.event !== null && given.event !== "") {
    const items = Array.isArray(given.event) ? given.event : [given.event];
    const seenTopics = new Set<string>();
    for (const item of items) {
      let rawTopic: unknown;
      let filter: RoutineEventFilter | undefined;
      if (typeof item === "string") {
        rawTopic = item;
      } else if (item && typeof item === "object" && !Array.isArray(item)) {
        const obj = item as Record<string, unknown>;
        const badKey = Object.keys(obj).find(
          (k) => !["topic", "contains", "where", "description"].includes(k),
        );
        if (badKey)
          return {
            error: `on.event takes topic, contains, where or description, not ${badKey}.`,
          };
        rawTopic = obj.topic;
        const cond = toolCondition(obj, "webhook", "on.event");
        if ("error" in cond) return cond;
        filter = cond.filter;
      } else {
        return { error: 'on.event must be a topic string or {"topic":"..."}.' };
      }
      const parsedTopic = SpaceEventTopicSchema.safeParse(rawTopic);
      if (!parsedTopic.success) {
        return { error: parsedTopic.error.issues[0]?.message ?? "Invalid event topic." };
      }
      if (seenTopics.has(parsedTopic.data)) continue;
      seenTopics.add(parsedTopic.data);
      spaceEvents.push({ kind: "event", topic: parsedTopic.data, ...filter });
    }
  }
  const appEvents: AppEventSub[] = [];
  if (given.app !== undefined && given.app !== null && given.app !== "") {
    const items = Array.isArray(given.app) ? given.app : [given.app];
    const seenApps = new Set<string>();
    for (const item of items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return {
          error: 'on.app must be {"provider":"...","app":"...","event":"...","accountId":"..."}.',
        };
      }
      const obj = item as Record<string, unknown>;
      const badKey = Object.keys(obj).find(
        (k) =>
          ![
            "provider",
            "app",
            "event",
            "accountId",
            "config",
            "contains",
            "where",
            "description",
          ].includes(k),
      );
      if (badKey) {
        return {
          error: `on.app takes provider, app, event, accountId, config, contains, where or description, not ${badKey}.`,
        };
      }
      const cond = toolCondition(obj, "webhook", "on.app");
      if ("error" in cond) return cond;
      const parsedApp = AppTriggerRoutineSubscriptionSchema.safeParse({
        kind: "app",
        provider: obj.provider,
        app: obj.app,
        event: obj.event,
        accountId: obj.accountId,
        ...(obj.config !== undefined ? { config: obj.config } : {}),
        ...cond.filter,
      });
      if (!parsedApp.success) {
        return {
          error: parsedApp.error.issues[0]?.message ?? "Invalid app trigger subscription.",
        };
      }
      const dedupeKey = `${parsedApp.data.provider}:${parsedApp.data.app}:${parsedApp.data.event}:${parsedApp.data.accountId}:${appTriggerConfigHash(parsedApp.data.config)}`;
      if (seenApps.has(dedupeKey)) continue;
      seenApps.add(dedupeKey);
      appEvents.push(parsedApp.data);
    }
  }
  const flag = (key: "webhook" | "git") => {
    const field = fields[key];
    if (field === undefined || field === null || field === "") return false;
    if (typeof field === "boolean") return field;
    return undefined;
  };
  const webhook = flag("webhook");
  const git = flag("git");
  if (webhook === undefined || git === undefined) {
    return { error: "on.webhook and on.git are true or false." };
  }
  if (
    fields.chat !== undefined &&
    fields.chat !== null &&
    (typeof fields.chat !== "string" || fields.chat.length > MAX_CHAT_NAME_LENGTH)
  ) {
    return { error: "on.chat is the name of a connected chat app." };
  }
  const chat = typeof fields.chat === "string" && fields.chat.trim() ? fields.chat.trim() : null;
  let email: RoutineEmailSenders | null = null;
  if (fields.email !== undefined && fields.email !== null && fields.email !== "") {
    const parsed = RoutineEmailSendersSchema.safeParse(fields.email);
    if (!parsed.success) return { error: 'on.email is "owner" or "domain".' };
    email = parsed.data;
  }
  // A condition on a trigger left off would narrow nothing, so it is dropped with it.
  const on = { webhook, git, chat, email };
  for (const name of ["webhook", "git", "chat", "email"] as const) {
    if (!on[name]) delete filters[name];
  }
  return {
    ok: true,
    on: {
      ...on,
      filters,
      ...(spaceEvents.length ? { spaceEvents } : {}),
      ...(appEvents.length ? { appEvents } : {}),
    },
  };
}

/** A chat app's name is a word or two; anything longer is not one. */
const MAX_CHAT_NAME_LENGTH = 80;

/**
 * A tool's `on` as only the events it turns on, trimmed: `{}` when it turns none on (on an update,
 * that removes them), undefined when it was left out. The approval
 * card, the stored request and the handler all see this form, so padding in a field the
 * handler ignores can't push an event past what the card shows.
 */
export function canonicalToolEvents(
  value: unknown,
): { ok: true; on: Record<string, unknown> | undefined } | { error: string } {
  if (value === undefined || value === null || value === "") return { ok: true, on: undefined };
  const parsed = toolEventsFromArg(value);
  if ("error" in parsed) return parsed;
  const { webhook, git, chat, email, filters, spaceEvents = [], appEvents = [] } = parsed.on;
  const on = {
    ...(webhook ? { webhook: withFilter(true, undefined, filters.webhook) } : {}),
    ...(git ? { git: withFilter(true, undefined, filters.git) } : {}),
    ...(chat ? { chat: withFilter(chat, "app", filters.chat) } : {}),
    ...(email ? { email: withFilter(email, "senders", filters.email) } : {}),
    ...(spaceEvents.length ? { event: formatSpaceEventView(spaceEvents) } : {}),
    ...(appEvents.length ? { app: formatAppEventView(appEvents) } : {}),
  };
  return { ok: true, on };
}

/** Resolve the tool's display name to a provider before comparing or storing an approval. */
export function toolSubscriptions(on: ToolEvents, provider: string | null): RoutineSubscription[] {
  const subscriptions: RoutineSubscription[] = [];
  if (on.webhook) subscriptions.push({ kind: "webhook", ...on.filters.webhook });
  if (on.git) subscriptions.push({ kind: "git", ...on.filters.git });
  if (on.email) subscriptions.push({ kind: "email", senders: on.email, ...on.filters.email });
  if (provider) subscriptions.push({ kind: "chat", provider, ...on.filters.chat });
  return [...subscriptions, ...(on.spaceEvents ?? []), ...(on.appEvents ?? [])];
}

/**
 * The routine events a bot's `on` asks for, checked against what the bot can receive. Webhook,
 * Git and email deliveries run as the bot's creator and a chat message as the person who linked
 * the app, the creator again, so only their routines start on events: anyone else's would never
 * run. A chat trigger names the app this bot is connected to; email needs this server to receive
 * mail and the bot an address, as the routine editor requires.
 */
export async function resolveRoutineEvents(
  deps: {
    prisma: PrismaClient;
    inboundEmailDomain?: string | undefined;
    appTriggers?: { getProvider(id: string): unknown };
  },
  bot: { id: string; userId: string; spaceId?: string },
  userId: string,
  on: ToolEvents,
): Promise<{ ok: true; events: RoutineEvents } | { error: string }> {
  const spaceEvents = on.spaceEvents ?? [];
  const appEvents = on.appEvents ?? [];
  let messageProvider: string | null = null;
  if (
    !on.webhook &&
    !on.git &&
    !on.chat &&
    !on.email &&
    spaceEvents.length === 0 &&
    appEvents.length === 0
  ) {
    return { ok: true, events: [] };
  }
  if (bot.userId !== userId) {
    return { error: "Only the bot's creator can start its routines from events." };
  }
  if (on.chat) {
    const identity = await deps.prisma.messagingIdentity.findUnique({
      where: { botId_userId: { botId: bot.id, userId } },
      select: { provider: true },
    });
    if (!identity) {
      return { error: "This bot is not connected to a chat app. The user connects one first." };
    }
    const provider = messagingProviderNamed(on.chat, [identity.provider]);
    if (!provider) {
      return {
        error: `This bot's chat app is ${messagingProviderName(identity.provider)}, not ${on.chat}.`,
      };
    }
    messageProvider = provider;
  }
  if (on.email) {
    const error = await emailTriggerError(deps.prisma, deps.inboundEmailDomain, bot.id);
    if (error) return { error };
  }
  if (appEvents.length > 0) {
    for (const sub of appEvents) {
      if (deps.appTriggers && !deps.appTriggers.getProvider(sub.provider)) {
        return {
          error: `App trigger provider "${sub.provider}" is not configured on this server.`,
        };
      }
    }
    if (typeof deps.prisma.externalTriggerAccount?.findMany === "function") {
      const accountIds = [...new Set(appEvents.map((sub) => sub.accountId))];
      const accounts = await deps.prisma.externalTriggerAccount.findMany({
        where: {
          ...(bot.spaceId ? { spaceId: bot.spaceId } : {}),
          userId,
          id: { in: accountIds },
        },
        select: { id: true, provider: true, app: true },
      });
      const byId = new Map(accounts.map((a) => [a.id, a]));
      for (const sub of appEvents) {
        const account = byId.get(sub.accountId);
        if (!account || account.provider !== sub.provider || account.app !== sub.app) {
          return { error: "Connected trigger account not found for this app." };
        }
      }
    }
  }
  const combined = RoutineSubscriptionsSchema.safeParse(toolSubscriptions(on, messageProvider));
  if (!combined.success) {
    return {
      error: combined.error.issues[0]?.message ?? "Too many event subscriptions.",
    };
  }
  return { ok: true, events: combined.data };
}

const WEBHOOK_KEY_KIND = "webhook";

/**
 * Store a new webhook key for the bot and return it. The key signs both its webhook and its Git
 * deliveries. `replace` rotates an existing key; without it, a bot that already has one keeps it
 * and nothing is returned, so a key in use elsewhere never changes under it. A key stored here
 * but not saved (another one landed first) is removed by the store's write-ahead cleanup.
 */
export async function storeBotWebhookKey(
  deps: { prisma: PrismaClient; secretStore: Pick<SecretStore, "put" | "delete" | "isRemote"> },
  bot: { id: string; spaceId: string; userId: string },
  context: AdapterContext,
  options: { replace: boolean },
): Promise<string | null> {
  if (!options.replace) {
    const current = await deps.prisma.bot.findUnique({
      where: { id: bot.id },
      select: { webhookSecretId: true },
    });
    if (current?.webhookSecretId) return null;
  }
  const plaintext = randomBytes(32).toString("base64url");
  const stored = await deps.secretStore.put(plaintext, context);
  // A key another request saved first, or a bot gone meanwhile, leaves this one unheld: drop it.
  const saved = await persistPreparedSecret(deps.prisma, deps.secretStore, stored, () =>
    deps.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<Array<{ webhookSecretId: string | null }>>`
      SELECT "webhookSecretId" FROM "bots" WHERE id = ${bot.id} FOR UPDATE`;
      if (!locked) return false;
      const previousSecretId = locked.webhookSecretId;
      if (previousSecretId && !options.replace) return false;
      await tx.secret.create({
        data: {
          id: stored.id,
          userId: bot.userId,
          spaceId: bot.spaceId,
          kind: WEBHOOK_KEY_KIND,
          ciphertext: stored.ciphertext,
        },
      });
      await tx.bot.update({ where: { id: bot.id }, data: { webhookSecretId: stored.id } });
      if (previousSecretId) {
        await tx.secret.deleteMany({
          where: {
            id: previousSecretId,
            spaceId: bot.spaceId,
            userId: bot.userId,
            kind: WEBHOOK_KEY_KIND,
          },
        });
      }
      return true;
    }),
  );
  return saved ? plaintext : null;
}
