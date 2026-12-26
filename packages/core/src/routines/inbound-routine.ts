import type {
  RoutineEventFilter,
  RoutineEventFilters,
  RoutineEventTrigger,
  RoutineSubscription,
  RoutineSubscriptionKind,
} from "@rakazo/contracts";
import { appTriggerConfigHash, ROUTINE_EVENT_WHOLE_FIELDS } from "@rakazo/contracts";

export type InboundRoutine = { name: string; prompt: string };

/** How an inbound delivery (webhook, GitHub, messaging) quotes a routine it runs. */
export function inboundRoutineBlock(routine: InboundRoutine): string {
  return `Run routine "${routine.name}":\n${routine.prompt.trim()}`;
}

/** The tag that fences an inbound delivery's untrusted payload, as escaped JSON, in its task prompt. */
export const INBOUND_PAYLOAD_TAG = "untrusted_delivery_payload";

/**
 * The prompts of the routines an inbound task starts with. Those blocks come first and the
 * untrusted payload after them, and each must match one of `routines` exactly, so text in the
 * payload can never be taken for the owner's instructions.
 */
export function inboundRoutinePrompts(taskPrompt: string, routines: InboundRoutine[]): string[] {
  // Longest first: names need not be unique, and one routine's block can begin another's.
  const blocks = routines
    .map((routine) => ({
      block: `${inboundRoutineBlock(routine)}\n`,
      prompt: routine.prompt.trim(),
    }))
    .sort((a, b) => b.block.length - a.block.length);
  const prompts: string[] = [];
  let rest = taskPrompt;
  for (;;) {
    const match = blocks.find(({ block }) => rest.startsWith(block));
    if (!match) return prompts;
    prompts.push(match.prompt);
    rest = rest.slice(match.block.length);
  }
}

/** How many routines one inbound delivery starts, newest first. */
export const INBOUND_ROUTINE_MAX = 5;

/** A field's value as an event carries it; a list matches when any of its items does. */
export type EventFieldValue = string | number | boolean;

/** An event as a trigger's condition reads it: all of its text, and its fields by name. */
export type RoutineEvent = {
  text: string;
  /** Undefined when the event has no such field, which no value matches. */
  field?: (name: string) => EventFieldValue | readonly EventFieldValue[] | undefined;
};

/** Parts of a path a JSON event is followed through before the field counts as missing. */
const EVENT_PATH_MAX_DEPTH = 32;

/**
 * A field of a JSON event by dotted path (`data.object.status`, `labels.0.name`). A key that itself
 * holds a dot is taken whole first. Text, numbers, yes/no and lists of them keep their kind; an
 * object, or a list holding one, reads as its JSON. Null and a missing key are no field at all.
 */
export function jsonEventField(
  event: unknown,
  path: string,
): EventFieldValue | EventFieldValue[] | undefined {
  let value = event;
  let rest = path;
  for (let depth = 0; depth < EVENT_PATH_MAX_DEPTH; depth++) {
    if (!value || typeof value !== "object") return undefined;
    let key = rest;
    while (!Object.hasOwn(value, key)) {
      const dot = key.lastIndexOf(".");
      if (dot <= 0) return undefined;
      key = key.slice(0, dot);
    }
    value = (value as Record<string, unknown>)[key];
    if (key.length < rest.length) {
      rest = rest.slice(key.length + 1);
      continue;
    }
    if (value === null || value === undefined) return undefined;
    const plain = (item: unknown): item is EventFieldValue =>
      ["string", "number", "boolean"].includes(typeof item);
    if (plain(value)) return value;
    if (Array.isArray(value) && value.every(plain)) return value;
    return JSON.stringify(value);
  }
  return undefined;
}

/** A JSON item or event as a condition reads it: its JSON as text, its fields by dotted path. */
export function jsonRoutineEvent(value: unknown): RoutineEvent {
  return { text: JSON.stringify(value) ?? "", field: (name) => jsonEventField(value, name) };
}

const YES = ["true", "yes"];
const NO = ["false", "no"];

/** Text contains one of the values, or is one when `whole`; a number or yes/no equals one. */
function fieldMatches(
  value: EventFieldValue | readonly EventFieldValue[] | undefined,
  accepted: readonly string[],
  whole: boolean,
): boolean {
  if (value === undefined) return false;
  const items: readonly EventFieldValue[] = Array.isArray(value)
    ? value
    : [value as EventFieldValue];
  return items.some((item) =>
    accepted.some((wanted) => {
      const word = wanted.toLowerCase();
      if (typeof item === "string") {
        const lower = item.toLowerCase();
        return whole ? lower === word : lower.includes(word);
      }
      if (typeof item === "boolean") return (item ? YES : NO).includes(word);
      return String(item) === word;
    }),
  );
}

/** Reads one event for any number of conditions, lowering its text and fields only once. */
function eventReader(event: RoutineEvent, whole: readonly string[] = []) {
  let text: string | undefined;
  const fields = new Map<string, ReturnType<NonNullable<RoutineEvent["field"]>>>();
  return (filter: RoutineEventFilter | undefined): boolean => {
    if (filter?.contains) {
      text ??= event.text.toLowerCase();
      const haystack = text;
      if (!filter.contains.some((phrase) => haystack.includes(phrase.toLowerCase()))) return false;
    }
    return Object.entries(filter?.where ?? {}).every(([name, accepted]) => {
      if (!fields.has(name)) fields.set(name, event.field?.(name));
      return fieldMatches(fields.get(name), accepted, whole.includes(name));
    });
  };
}

/**
 * Whether an event passes one trigger's condition: its text contains one of the words, and every
 * named field matches one of its values. No condition passes every event.
 */
export function eventPassesFilter(filter: RoutineEventFilter | undefined, event: RoutineEvent) {
  return eventReader(event)(filter);
}

/**
 * The routines an event of `trigger` starts: those whose condition for that trigger it passes,
 * whatever its capitals. Narrowed before `max` is applied, so routines the event does not start
 * never crowd out one it does.
 */
export function routinesStartedBy<T extends { eventFilters: RoutineEventFilters }>(
  routines: Iterable<T>,
  trigger: RoutineEventTrigger,
  event: RoutineEvent,
  max = Number.POSITIVE_INFINITY,
): T[] {
  const passes = eventReader(event, ROUTINE_EVENT_WHOLE_FIELDS[trigger]);
  const started: T[] = [];
  if (max <= 0) return started;
  for (const routine of routines) {
    if (passes(routine.eventFilters[trigger])) started.push(routine);
    if (started.length >= max) break;
  }
  return started;
}

/**
 * The routines whose canonical `subscriptions` match an inbound event of `kind`, preserving
 * source-specific whole-value field matching (`ROUTINE_EVENT_WHOLE_FIELDS`).
 */
export function routinesMatchingSubscription<
  T extends { subscriptions: readonly RoutineSubscription[] },
>(
  routines: Iterable<T>,
  kind: Exclude<RoutineSubscriptionKind, "event" | "app">,
  event: RoutineEvent,
  max = Number.POSITIVE_INFINITY,
): T[] {
  const passes = eventReader(event, ROUTINE_EVENT_WHOLE_FIELDS[kind]);
  const started: T[] = [];
  if (max <= 0) return started;
  for (const routine of routines) {
    const matched = routine.subscriptions.some(
      (sub) => sub.kind === kind && passes({ contains: sub.contains, where: sub.where }),
    );
    if (matched) started.push(routine);
    if (started.length >= max) break;
  }
  return started;
}

/** An event's routines by the bot they run as, each bot's in the order given. */
export function routinesByBot<T extends { botId: string }>(
  routines: Iterable<T>,
): Map<string, T[]> {
  const byBot = new Map<string, T[]>();
  for (const routine of routines) {
    const own = byBot.get(routine.botId);
    if (own) own.push(routine);
    else byBot.set(routine.botId, [routine]);
  }
  return byBot;
}

/** A routine an event starts, once the event also fits `description` when it has one. */
export type DescribedRoutine<T> = T & { description?: string | undefined };

/**
 * The routines with a subscription that `matches` the event. Any one of them starts the routine,
 * so it takes a description only when every one that matched has one.
 */
function describedMatches<T extends { subscriptions: readonly RoutineSubscription[] }>(
  routines: Iterable<T>,
  matches: (sub: RoutineSubscription) => boolean,
): DescribedRoutine<T>[] {
  return [...routines].flatMap((routine) => {
    const matched = routine.subscriptions.filter(matches);
    if (!matched.length) return [];
    const descriptions = matched.flatMap((sub) =>
      "description" in sub && sub.description ? [sub.description] : [],
    );
    const description =
      descriptions.length === matched.length ? descriptions.join("\nor\n") : undefined;
    return [{ ...routine, description }];
  });
}

/**
 * The routines whose canonical `subscriptions` match a published Space event topic and payload.
 */
export function routinesMatchingSpaceEvent<
  T extends { subscriptions: readonly RoutineSubscription[] },
>(routines: Iterable<T>, topic: string, event: RoutineEvent): DescribedRoutine<T>[] {
  const passes = eventReader(event);
  return describedMatches(
    routines,
    (sub) =>
      sub.kind === "event" &&
      sub.topic === topic &&
      passes({ contains: sub.contains, where: sub.where }),
  );
}

/**
 * The routines whose canonical `subscriptions` match an external app push trigger event.
 */
export function routinesMatchingAppTrigger<
  T extends { subscriptions: readonly RoutineSubscription[] },
>(
  routines: Iterable<T>,
  target: {
    provider: string;
    app: string;
    event: string;
    accountId: string;
    configHash?: string;
  },
  event: RoutineEvent,
): DescribedRoutine<T>[] {
  const passes = eventReader(
    event,
    target.app === "github" ? ROUTINE_EVENT_WHOLE_FIELDS.git : undefined,
  );
  return describedMatches(
    routines,
    (sub) =>
      sub.kind === "app" &&
      sub.provider === target.provider &&
      sub.app === target.app &&
      sub.event === target.event &&
      sub.accountId === target.accountId &&
      (target.configHash === undefined || appTriggerConfigHash(sub.config) === target.configHash) &&
      passes({ contains: sub.contains, where: sub.where }),
  );
}
