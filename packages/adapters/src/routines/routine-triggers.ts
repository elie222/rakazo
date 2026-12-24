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
  filtersForActiveTriggers,
  ROUTINE_DESCRIBED_TRIGGERS,
  ROUTINE_DESCRIPTION_UNSUPPORTED,
  ROUTINE_EVENT_CONTAINS_MAX,
  ROUTINE_EVENT_DESCRIPTION_MAX_LENGTH,
  ROUTINE_EVENT_FIELD_VALUES_MAX,
  ROUTINE_EVENT_FIELDS,
  ROUTINE_EVENT_PHRASE_MAX_LENGTH,
  ROUTINE_EVENT_TRIGGERS,
  ROUTINE_EVENT_WHERE_MAX,
  RoutineEmailSendersSchema,
  RoutineEventContainsSchema,
  RoutineEventDescriptionSchema,
  RoutineEventFiltersSchema,
  RoutineEventWhereSchema,
  RoutineSubscriptionsSchema,
  RoutineWatchSchema,
  routineEventTriggers,
  routineWatchNarrowable,
  SpaceEventTopicSchema,
  subscriptionsFromLegacyRoutine,
} from "@rakazo/contracts";
import type { RoutineEvent } from "@rakazo/core";
import {
  messagingProviderName,
  messagingProviderNamed,
  quotedEventPhrases,
  routinesStartedBy,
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
    webhookEnabled: boolean;
    githubEnabled: boolean;
    emailSenders: unknown;
    watch: unknown;
    messageProvider: string | null;
    crons: string[];
  },
  origin: RoutineCreated["origin"],
): void {
  const triggerKind: RoutineCreated["triggerKind"] = row.webhookEnabled
    ? "webhook"
    : row.githubEnabled
      ? "github"
      : row.emailSenders
        ? "email"
        : row.watch
          ? "watch"
          : row.messageProvider
            ? "message"
            : row.crons.length > 0
              ? "schedule"
              : "manual";
  analytics?.capture(userId, { name: "routine_created", triggerKind, origin });
}

export const EMAIL_NOT_RECEIVED = "This server doesn't receive email.";

type SpaceEventSub = Extract<RoutineSubscription, { kind: "event" }>;
type AppEventSub = Extract<RoutineSubscription, { kind: "app" }>;

/** The events besides its timing that start a routine, as the routine row stores them. */
export type RoutineEvents = {
  webhookEnabled: boolean;
  githubEnabled: boolean;
  messageProvider: string | null;
  emailSenders: RoutineEmailSenders | null;
  /** Which events of each trigger start the routine. */
  eventFilters: RoutineEventFilters;
  /** Canonical Space event subscriptions (`kind: "event"`). */
  eventSubscriptions?: SpaceEventSub[];
  /** Canonical external app push trigger subscriptions (`kind: "app"`). */
  appSubscriptions?: AppEventSub[];
};

export const NO_ROUTINE_EVENTS: RoutineEvents = {
  webhookEnabled: false,
  githubEnabled: false,
  messageProvider: null,
  emailSenders: null,
  eventFilters: {},
};

type StoredRoutineEvents = Omit<
  RoutineEvents,
  "emailSenders" | "eventFilters" | "eventSubscriptions" | "appSubscriptions"
> & {
  id: string;
  emailSenders: string | null;
  eventFilters: unknown;
  subscriptions?: unknown;
};

/** A stored change trigger as far as `routineWatchNarrowable` reads it. */
function storedWatch(row: { id: string; watch: unknown }) {
  return readJsonColumn(
    RoutineWatchSchema.nullable(),
    row.watch,
    { table: "routines", column: "watch", id: row.id },
    "reject",
  );
}

/** Whether a watch an update replaces could have had a condition; one that cannot be read may. */
function replacedWatchNarrowed(watch: unknown): boolean {
  if (watch == null) return false;
  const parsed = RoutineWatchSchema.safeParse(watch);
  return !parsed.success || routineWatchNarrowable(parsed.data);
}

const eventFiltersColumn = (id: string) => ({ table: "routines", column: "eventFilters", id });

function storedSpaceEvents(subscriptions: unknown): SpaceEventSub[] {
  if (!subscriptions) return [];
  const parsed = RoutineSubscriptionsSchema.safeParse(subscriptions);
  return parsed.success ? parsed.data.filter((sub) => sub.kind === "event") : [];
}

function storedAppEvents(subscriptions: unknown): AppEventSub[] {
  if (!subscriptions) return [];
  const parsed = RoutineSubscriptionsSchema.safeParse(subscriptions);
  return parsed.success ? parsed.data.filter((sub) => sub.kind === "app") : [];
}

function storedNonLegacySubscriptions(subscriptions: unknown) {
  if (!subscriptions) return [];
  const parsed = RoutineSubscriptionsSchema.safeParse(subscriptions);
  return parsed.success
    ? parsed.data.filter((sub) => sub.kind === "event" || sub.kind === "app")
    : [];
}

export function hasRoutineEvents(
  events: Omit<StoredRoutineEvents, "id" | "eventFilters"> & {
    eventSubscriptions?: SpaceEventSub[];
    appSubscriptions?: AppEventSub[];
  },
): boolean {
  return Boolean(
    events.webhookEnabled ||
      events.githubEnabled ||
      events.messageProvider ||
      events.emailSenders ||
      (events.eventSubscriptions && events.eventSubscriptions.length > 0) ||
      (events.appSubscriptions && events.appSubscriptions.length > 0) ||
      storedNonLegacySubscriptions(events.subscriptions).length > 0,
  );
}

/**
 * Dual-write payload keeping canonical `subscriptions` in sync with legacy per-source columns
 * during rolling deploys.
 * compat-shim(after v0.41.0)
 */
export function routineSubscriptionWriteData(events: RoutineEvents) {
  return {
    subscriptions: [
      ...subscriptionsFromLegacyRoutine(events),
      ...(events.eventSubscriptions ?? []),
      ...(events.appSubscriptions ?? []),
    ],
    webhookEnabled: events.webhookEnabled,
    githubEnabled: events.githubEnabled,
    messageProvider: events.messageProvider,
    emailSenders: events.emailSenders,
    eventFilters: events.eventFilters,
  };
}

/**
 * A routine row's events as a tool carries them. Email senders or conditions that cannot be read
 * stop the tool rather than being saved back as none.
 */
export function storedRoutineEvents(row: StoredRoutineEvents): RoutineEvents {
  return {
    webhookEnabled: row.webhookEnabled,
    githubEnabled: row.githubEnabled,
    messageProvider: row.messageProvider,
    emailSenders: readJsonColumn(
      RoutineEmailSendersSchema.nullable(),
      row.emailSenders,
      { table: "routines", column: "emailSenders", id: row.id },
      "reject",
    ),
    eventFilters: readJsonColumn(
      RoutineEventFiltersSchema,
      row.eventFilters,
      eventFiltersColumn(row.id),
      "reject",
    ),
    eventSubscriptions: storedSpaceEvents(row.subscriptions),
    appSubscriptions: storedAppEvents(row.subscriptions),
  };
}

/**
 * The conditions an update saves: the ones it sends, or else the stored ones. Either way a trigger
 * the routine no longer has takes its condition with it, so the condition never narrows that
 * trigger once it is added again. Undefined leaves the stored conditions as they are. A chat
 * condition names one app's senders and channels, so switching apps drops it unless one is sent.
 *
 * `replacesWatch` says the update sets the watch itself, so a stored one that cannot be read
 * never blocks it: that watch is taken to have had a condition, which the new one drops unless
 * it can carry one too. An update that keeps the watch reads it only to rewrite the conditions.
 */
export function eventFiltersAfterUpdate(
  existing: StoredRoutineEvents & { watch: unknown },
  requested: RoutineEventFilters | undefined,
  triggers: Parameters<typeof routineEventTriggers>[0],
  replacesWatch = false,
): RoutineEventFilters | undefined {
  const has = routineEventTriggers(triggers);
  const hadOthers = routineEventTriggers({ ...existing, watch: null });
  const removesOther = ROUTINE_EVENT_TRIGGERS.some(
    (trigger) => trigger !== "watch" && hadOthers[trigger] && !has[trigger],
  );
  const switchesChat = Boolean(
    existing.messageProvider &&
      triggers.messageProvider &&
      existing.messageProvider !== triggers.messageProvider,
  );
  if (!requested && !removesOther && !replacesWatch && !switchesChat) return undefined;
  const hadWatch = replacesWatch
    ? replacedWatchNarrowed(existing.watch)
    : routineWatchNarrowable(storedWatch(existing));
  const removed = removesOther || (hadWatch && !has.watch);
  if (!requested && !removed && !switchesChat) return undefined;
  const filters = requested ?? storedRoutineEvents(existing).eventFilters;
  return filtersForActiveTriggers(filters, {
    ...has,
    chat: has.chat && (!switchesChat || Boolean(requested?.chat)),
  });
}

/**
 * One trigger's stored condition. One that cannot be read stops the check that needs it, rather
 * than letting every change through.
 */
export function storedRoutineFilter(
  row: { id: string; eventFilters?: unknown },
  trigger: RoutineEventTrigger,
): RoutineEventFilter | undefined {
  if (row.eventFilters === undefined) return undefined;
  const filters = readJsonColumn(
    RoutineEventFiltersSchema,
    row.eventFilters,
    eventFiltersColumn(row.id),
    "reject",
  );
  return filters[trigger];
}

/**
 * The routines an event of `trigger` starts (`routinesStartedBy`), over rows as stored. A row whose
 * conditions cannot be read starts nothing and is reported, never started as if it had none.
 */
export function storedRoutinesStartedBy<T extends { id: string; eventFilters: unknown }>(
  rows: readonly T[],
  trigger: RoutineEventTrigger,
  event: RoutineEvent,
  max?: number,
): T[] {
  function* readable() {
    for (const row of rows) {
      try {
        const eventFilters = readJsonColumn(
          RoutineEventFiltersSchema,
          row.eventFilters,
          eventFiltersColumn(row.id),
          "reject",
        );
        yield { row, eventFilters };
      } catch (error) {
        if (!(error instanceof JsonColumnMismatchError)) throw error;
        reportJsonColumnOnce(
          "A routine's event conditions cannot be read; it starts on none",
          error.row,
        );
      }
    }
  }
  return routinesStartedBy(readable(), trigger, event, max).map(({ row }) => row);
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

function formatSpaceEventView(events: SpaceEventSub[]) {
  const formatted = events.map((sub) =>
    withFilter(
      sub.topic,
      "topic",
      sub.contains || sub.where
        ? {
            ...(sub.contains ? { contains: sub.contains } : {}),
            ...(sub.where ? { where: sub.where } : {}),
          }
        : undefined,
    ),
  );
  return formatted.length === 1 ? formatted[0] : formatted;
}

function formatAppEventView(apps: AppEventSub[]) {
  const formatted = apps.map((sub) => ({
    provider: sub.provider,
    app: sub.app,
    event: sub.event,
    accountId: sub.accountId,
    ...(sub.contains ? { contains: sub.contains } : {}),
    ...(sub.where ? { where: sub.where } : {}),
  }));
  return formatted.length === 1 ? formatted[0] : formatted;
}

/** A routine's events as a bot reads and writes them (`on`); absent ones are left out. */
export function routineEventsView(
  row: Omit<StoredRoutineEvents, "id"> & {
    id?: string;
    eventSubscriptions?: SpaceEventSub[];
    appSubscriptions?: AppEventSub[];
  },
  filters = readJsonColumn(
    RoutineEventFiltersSchema,
    row.eventFilters,
    eventFiltersColumn(row.id ?? "unsaved"),
    { fallback: {} },
  ),
) {
  const email = RoutineEmailSendersSchema.safeParse(row.emailSenders).data;
  const eventSubscriptions = row.eventSubscriptions ?? storedSpaceEvents(row.subscriptions);
  const appSubscriptions = row.appSubscriptions ?? storedAppEvents(row.subscriptions);
  return {
    ...(row.webhookEnabled ? { webhook: withFilter(true, undefined, filters.webhook) } : {}),
    ...(row.githubEnabled ? { git: withFilter(true, undefined, filters.git) } : {}),
    ...(row.messageProvider
      ? { chat: withFilter(messagingProviderName(row.messageProvider), "app", filters.chat) }
      : {}),
    ...(email ? { email: withFilter(email, "senders", filters.email) } : {}),
    ...(eventSubscriptions.length ? { event: formatSpaceEventView(eventSubscriptions) } : {}),
    ...(appSubscriptions.length ? { app: formatAppEventView(appSubscriptions) } : {}),
  };
}

export function routineTriggerListView(row: StoredRoutineEvents & { watch: unknown }) {
  const watch = row.watch ? { watch: row.watch } : {};
  if (!row.watch && !hasRoutineEvents(row)) return {};
  try {
    const filters = readJsonColumn(
      RoutineEventFiltersSchema,
      row.eventFilters,
      eventFiltersColumn(row.id),
      "reject",
    );
    const watched = filters.watch && RoutineWatchSchema.safeParse(row.watch).data;
    return {
      ...watch,
      ...(watched ? { watch: { ...watched, ...filters.watch } } : {}),
      ...(hasRoutineEvents(row) ? { on: routineEventsView(row, filters) } : {}),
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

/** A tool's `description` as the routine stores it; empty when it gives none. */
function toolEventDescription(value: unknown): string | undefined {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return undefined;
  return value.trim() && RoutineEventDescriptionSchema.safeParse(value).data;
}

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
  const conditions = ROUTINE_DESCRIBED_TRIGGERS.includes(name)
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
  const description = toolEventDescription(fields.description);
  if (description === undefined) return { error: `${label}.${DESCRIPTION_ERROR}` };
  if (description && !ROUTINE_DESCRIBED_TRIGGERS.includes(name))
    return { error: `${ROUTINE_DESCRIPTION_UNSUPPORTED}.` };
  const filter = {
    ...(contains.length ? { contains } : {}),
    ...(Object.keys(where).length ? { where } : {}),
    ...(description ? { description } : {}),
  };
  return Object.keys(filter).length ? { filter } : {};
}

export function toolWatchFilter(raw: unknown, watch: RoutineWatch) {
  const read = toolCondition(raw as Record<string, unknown>, "watch", "watch");
  if ("error" in read) return read;
  if (read.filter && !routineWatchNarrowable(watch)) {
    return { error: "watch.contains and watch.where need a tool or command watch with track." };
  }
  return read;
}

/** New events for a routine, keeping the condition its watch already had. */
export function withStoredWatchFilter(events: RoutineEvents, stored: RoutineEvents): RoutineEvents {
  const watch = stored.eventFilters.watch;
  return watch ? { ...events, eventFilters: { ...events.eventFilters, watch } } : events;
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
        const badKey = Object.keys(obj).find((k) => !["topic", "contains", "where"].includes(k));
        if (badKey) return { error: `on.event takes topic, contains or where, not ${badKey}.` };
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
        (k) => !["provider", "app", "event", "accountId", "contains", "where"].includes(k),
      );
      if (badKey) {
        return {
          error: `on.app takes provider, app, event, accountId, contains or where, not ${badKey}.`,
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
        ...cond.filter,
      });
      if (!parsedApp.success) {
        return {
          error: parsedApp.error.issues[0]?.message ?? "Invalid app trigger subscription.",
        };
      }
      const dedupeKey = `${parsedApp.data.provider}:${parsedApp.data.app}:${parsedApp.data.event}:${parsedApp.data.accountId}`;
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

/** Whether a tool's `on` turns any event on; one it cannot read saves nothing, so asks none. */
export function asksRoutineEvents(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return false;
  const parsed = toolEventsFromArg(value);
  if ("error" in parsed) return false;
  const { webhook, git, chat, email, spaceEvents = [], appEvents = [] } = parsed.on;
  return Boolean(webhook || git || chat || email || spaceEvents.length > 0 || appEvents.length > 0);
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
  const events: RoutineEvents = {
    webhookEnabled: on.webhook,
    githubEnabled: on.git,
    messageProvider: null,
    emailSenders: on.email,
    eventFilters: on.filters,
    ...(spaceEvents.length ? { eventSubscriptions: spaceEvents } : {}),
    ...(appEvents.length ? { appSubscriptions: appEvents } : {}),
  };
  if (
    !on.webhook &&
    !on.git &&
    !on.chat &&
    !on.email &&
    spaceEvents.length === 0 &&
    appEvents.length === 0
  ) {
    return { ok: true, events };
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
    events.messageProvider = provider;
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
  const combined = RoutineSubscriptionsSchema.safeParse([
    ...subscriptionsFromLegacyRoutine(events),
    ...spaceEvents,
    ...appEvents,
  ]);
  if (!combined.success) {
    return {
      error: combined.error.issues[0]?.message ?? "Too many event subscriptions.",
    };
  }
  return { ok: true, events };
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
