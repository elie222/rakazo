import { t } from "@lingui/core/macro";
import type {
  Routine,
  RoutineEventFilter,
  RoutineEventFilters,
  RoutineEventTrigger,
  RoutineEventWhere,
  RoutineSubscription,
  RoutineWatch,
  RoutineWatchInput,
} from "@rakazo/contracts";
import {
  AppTriggerRoutineSubscriptionSchema,
  appEventDescribable,
  appTriggerConfigHash,
  McpRoutineEventSchema,
  RESTOCK_VARIANT_MAX,
  ROUTINE_EVENT_CONTAINS_MAX,
  ROUTINE_EVENT_PHRASE_MAX_LENGTH,
  ROUTINE_WATCH_DEFAULT_MINUTES,
  RoutineWatchSchema,
  routineEventTriggers,
  SpaceEventTopicSchema,
  subscriptionsFromLegacyRoutine,
} from "@rakazo/contracts";
import type { RoutineDraft } from "@rakazo/core";
import {
  draftFromRoutine,
  emptyRoutineDraft,
  routineEventTriggered,
  routineNeedsOneShotArm,
  wallClock,
} from "@rakazo/core";
import { buildRoutineEventFilters } from "@rakazo/core/routine-presets";
import { modelOptionKey } from "../models/model-catalog";

/** Core's `ROUTINE_DEFAULT_NAME` and `ROUTINE_DEFAULT_PROMPT`, translated. */
export function routineDefaults(): { name: string; prompt: string } {
  return { name: t`Routine`, prompt: t`Check in.` };
}

function defaultArmRunAtLocal(timezone: string): string {
  return wallClock(new Date(Date.now() + 60 * 60 * 1000), timezone).slice(0, 16);
}

export { routineNeedsOneShotArm };

type SpaceEventDraft = {
  topic: string;
} & RoutineEventFilter;

export type AppTriggerDraft = {
  provider: string;
  app: string;
  event: string;
  accountId: string;
  config?: Record<string, unknown>;
} & RoutineEventFilter;

export type RoutineDraftState = RoutineDraft & {
  webhookEnabled: boolean;
  githubEnabled: boolean;
  messageProvider: string | null;
  /** Space event subscriptions (`kind: "event"`). */
  spaceEvents: SpaceEventDraft[];
  /** External app push trigger subscriptions (`kind: "app"`). */
  appTriggers: AppTriggerDraft[];
  /** Each trigger's comma-separated words or phrases; see Routine.eventFilters. */
  eventContains: Partial<Record<RoutineEventTrigger, string>>;
  /** The conditions the draft was opened with, kept whole while a field is untouched. */
  savedEventFilters: RoutineEventFilters;
  /** Each trigger's field conditions; set in chat, removed here. */
  eventWhere: Partial<Record<RoutineEventTrigger, RoutineEventWhere>>;
  /** Each trigger's description of which events count, once edited. */
  eventDescription: Partial<Record<RoutineEventTrigger, string>>;
  runAtLocal: string;
  /** Empty runs this routine on the bot's model. */
  modelKey: string;
  thinkingLevel: string;
  inChat: boolean;
  /** Its runs may use the owner's own computer; see Routine.useComputer. */
  useComputer: boolean;
  /** Null unless the routine starts when something changes. */
  watch: RoutineWatchDraft | null;
};

/** Whether outside events start it (webhook, Git, chat app, email, Space event, or app trigger), so it can't use the computer. */
export function routineDraftEventTriggered(draft: RoutineDraftState): boolean {
  return (
    routineEventTriggered(draft) || draft.spaceEvents.length > 0 || draft.appTriggers.length > 0
  );
}

/** What narrows a Space or app event, as it is saved: a part left empty is none. */
function draftCondition({ contains, where, description }: RoutineEventFilter): RoutineEventFilter {
  const described = description?.trim();
  return {
    ...(contains?.length ? { contains } : {}),
    ...(where && Object.keys(where).length ? { where } : {}),
    ...(described ? { description: described } : {}),
  };
}

export function subscriptionsFromDraft(
  draft: RoutineDraftState,
  eventFilters: RoutineEventFilters,
): { subscriptions: RoutineSubscription[] } | { error: string } {
  const seen = new Set<string>();
  const spaceEvents: Array<Extract<RoutineSubscription, { kind: "event" }>> = [];
  for (const item of draft.spaceEvents) {
    const parsed = SpaceEventTopicSchema.safeParse(item.topic);
    if (!parsed.success) {
      return {
        error: t`Enter a valid event topic (lowercase letters, numbers, dots, hyphens, or underscores).`,
      };
    }
    if (seen.has(parsed.data)) {
      return { error: t`Each Space event topic can only be added once.` };
    }
    seen.add(parsed.data);
    spaceEvents.push({
      kind: "event",
      topic: parsed.data,
      ...draftCondition(item),
    });
  }
  const seenApps = new Set<string>();
  const appTriggers: Array<Extract<RoutineSubscription, { kind: "app" }>> = [];
  for (const item of draft.appTriggers) {
    const cleanedConfig = item.config
      ? Object.fromEntries(
          Object.entries(item.config).filter(
            ([, v]) => v !== undefined && v !== null && (typeof v !== "string" || v.trim() !== ""),
          ),
        )
      : undefined;
    const parsed = AppTriggerRoutineSubscriptionSchema.safeParse({
      kind: "app",
      provider: item.provider,
      app: item.app,
      event: item.event,
      accountId: item.accountId,
      ...(cleanedConfig && Object.keys(cleanedConfig).length > 0 ? { config: cleanedConfig } : {}),
      // One written before the account was switched to an app that takes none goes with that app.
      ...draftCondition(appEventDescribable(item.app) ? item : { ...item, description: undefined }),
    });
    if (!parsed.success) {
      return { error: t`Connect an account and choose an app event before saving.` };
    }
    const key = `${parsed.data.provider}:${parsed.data.app}:${parsed.data.event}:${parsed.data.accountId}:${appTriggerConfigHash(parsed.data.config)}`;
    if (seenApps.has(key)) {
      return { error: t`Each app event can only be added once.` };
    }
    seenApps.add(key);
    appTriggers.push(parsed.data);
  }
  return {
    subscriptions: [
      ...subscriptionsFromLegacyRoutine({
        webhookEnabled: draft.webhookEnabled,
        githubEnabled: draft.githubEnabled,
        messageProvider: draft.messageProvider,
        emailSenders: draft.emailSenders,
        eventFilters,
      }),
      ...spaceEvents,
      ...appTriggers,
    ],
  };
}

/** Which of the draft's triggers can carry a condition; a watch needs tracked fields. */
export function draftEventTriggers(
  draft: Pick<
    RoutineDraftState,
    "webhookEnabled" | "githubEnabled" | "messageProvider" | "emailSenders" | "watch"
  >,
) {
  const track = draft.watch?.track
    .split(",")
    .map((field) => field.trim())
    .filter(Boolean);
  return routineEventTriggers({
    ...draft,
    watch: draft.watch && { kind: draft.watch.kind, track },
  });
}

export function eventFiltersFromDraft(
  draft: Pick<
    RoutineDraftState,
    | "eventContains"
    | "savedEventFilters"
    | "eventWhere"
    | "eventDescription"
    | "webhookEnabled"
    | "githubEnabled"
    | "messageProvider"
    | "emailSenders"
    | "watch"
  >,
): { filters: RoutineEventFilters; edited: boolean } | { error: string } {
  const result = buildRoutineEventFilters({
    active: draftEventTriggers(draft),
    saved: draft.savedEventFilters,
    text: draft.eventContains,
    fields: draft.eventWhere,
    descriptions: draft.eventDescription,
  });
  return "invalidPhrases" in result
    ? {
        error: t`Use up to ${ROUTINE_EVENT_CONTAINS_MAX} words or phrases of at most ${ROUTINE_EVENT_PHRASE_MAX_LENGTH} characters each.`,
      }
    : result;
}

/**
 * The draft without its chat app trigger. Its condition goes too: it names that app's senders and
 * channels, so another app added in its place starts without it.
 */
export function withoutMessageTrigger(draft: RoutineDraftState): RoutineDraftState {
  return {
    ...draft,
    messageProvider: null,
    eventContains: { ...draft.eventContains, chat: "" },
    eventWhere: { ...draft.eventWhere, chat: {} },
  };
}

/** The change trigger as the editor holds it: free text until saved. */
export type RoutineWatchDraft = {
  kind: RoutineWatch["kind"];
  /** One path per line. */
  paths: string;
  command: string;
  url: string;
  /** restock: the option or size to watch; empty for any. */
  variant: string;
  tool: string;
  mcpServerId: string;
  mcpEventName: string;
  /** JSON object of arguments for the tool. */
  args: string;
  /** Comma-separated field names; see RoutineWatch.track. */
  track: string;
  everyMinutes: number;
  loud: boolean;
};

export function emptyWatchDraft(): RoutineWatchDraft {
  return {
    kind: "files",
    paths: "",
    command: "",
    url: "",
    variant: "",
    tool: "",
    mcpServerId: "",
    mcpEventName: "",
    args: "{}",
    track: "",
    everyMinutes: ROUTINE_WATCH_DEFAULT_MINUTES,
    loud: false,
  };
}

function watchDraftFromRoutine(watch: RoutineWatch | null): RoutineWatchDraft | null {
  if (!watch) return null;
  return {
    kind: watch.kind,
    paths: (watch.paths ?? []).join("\n"),
    command: watch.command ?? "",
    url: watch.url ?? "",
    variant: watch.variant ?? "",
    tool: watch.tool ?? "",
    mcpServerId: watch.mcpEvent?.serverId ?? "",
    mcpEventName: watch.mcpEvent?.name ?? "",
    args: JSON.stringify(watch.mcpEvent?.arguments ?? watch.args ?? {}),
    track: (watch.track ?? []).join(", "),
    everyMinutes: watch.everyMinutes,
    loud: watch.loud,
  };
}

/** The draft as the api takes it, or the reason it cannot be saved. */
export function watchFromDraft(
  draft: RoutineWatchDraft,
): { watch: RoutineWatchInput } | { error: string } {
  const base = { kind: draft.kind, everyMinutes: draft.everyMinutes, loud: draft.loud };
  const fields = draft.track
    .split(",")
    .map((field) => field.trim())
    .filter(Boolean);
  const track = fields.length ? { track: fields } : {};
  if (draft.kind === "files") {
    const paths = draft.paths
      .split("\n")
      .map((path) => path.trim())
      .filter(Boolean);
    if (!paths.length) return { error: t`Add a file or folder to watch` };
    return { watch: { ...base, paths } };
  }
  if (draft.kind === "command") {
    if (!draft.command.trim()) return { error: t`Add a command to run` };
    return { watch: { ...base, command: draft.command.trim(), ...track } };
  }
  if (draft.kind === "http") {
    const parsed = RoutineWatchSchema.safeParse({ kind: "http", url: draft.url.trim() });
    if (!parsed.success) return { error: t`Enter an HTTPS URL` };
    return { watch: { ...base, url: parsed.data.url, ...track } };
  }
  if (draft.kind === "restock") {
    const variant = draft.variant.trim();
    const parsed = RoutineWatchSchema.safeParse({
      kind: "restock",
      url: draft.url.trim(),
      ...(variant ? { variant } : {}),
    });
    if (!parsed.success)
      return parsed.error.issues.some((issue) => issue.path[0] === "variant")
        ? { error: t`Variant must be at most ${RESTOCK_VARIANT_MAX} characters` }
        : { error: t`Enter an HTTPS URL` };
    return {
      watch: {
        ...base,
        url: parsed.data.url,
        ...(variant ? { variant: parsed.data.variant } : {}),
      },
    };
  }
  const mcp = draft.kind === "mcp";
  if (mcp && !draft.mcpServerId) return { error: t`Pick an MCP server` };
  if (mcp && !draft.mcpEventName) return { error: t`Pick an MCP event` };
  if (!mcp && !draft.tool.trim()) return { error: t`Pick a tool to check` };
  let args: unknown;
  try {
    args = JSON.parse(draft.args.trim() || "{}");
  } catch {
    return { error: mcp ? t`Event arguments must be JSON` : t`Tool arguments must be JSON` };
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return {
      error: mcp
        ? t`Event arguments must be a JSON object`
        : t`Tool arguments must be a JSON object`,
    };
  }
  if (mcp) {
    const parsed = McpRoutineEventSchema.safeParse({
      serverId: draft.mcpServerId,
      name: draft.mcpEventName,
      arguments: args,
    });
    if (!parsed.success) return { error: t`Check the MCP event arguments` };
    return { watch: { ...base, loud: false, mcpEvent: parsed.data } };
  }
  return {
    watch: { ...base, tool: draft.tool.trim(), args: args as Record<string, unknown>, ...track },
  };
}

export function emptyRoutineDraftState(): RoutineDraftState {
  return {
    ...emptyRoutineDraft(),
    webhookEnabled: false,
    githubEnabled: false,
    messageProvider: null,
    spaceEvents: [],
    appTriggers: [],
    eventContains: {},
    savedEventFilters: {},
    eventWhere: {},
    eventDescription: {},
    runAtLocal: "",
    modelKey: "",
    thinkingLevel: "",
    inChat: false,
    useComputer: false,
    watch: null,
  };
}

export function draftStateFromRoutine(routine: Routine): RoutineDraftState {
  const spaceEvents: SpaceEventDraft[] = (routine.subscriptions ?? [])
    .filter((sub): sub is Extract<RoutineSubscription, { kind: "event" }> => sub.kind === "event")
    .map(({ topic, ...condition }) => ({ topic, ...draftCondition(condition) }));
  const appTriggers: AppTriggerDraft[] = (routine.subscriptions ?? [])
    .filter((sub): sub is Extract<RoutineSubscription, { kind: "app" }> => sub.kind === "app")
    .map(({ provider, app, event, accountId, config, ...condition }) => ({
      provider,
      app,
      event,
      accountId,
      ...(config && Object.keys(config).length > 0 ? { config } : {}),
      ...draftCondition(condition),
    }));
  return {
    ...draftFromRoutine(routine),
    webhookEnabled: routine.webhookEnabled,
    githubEnabled: routine.githubEnabled,
    messageProvider: routine.messageProvider,
    spaceEvents,
    appTriggers,
    eventContains: {},
    savedEventFilters: routine.eventFilters,
    eventWhere: {},
    eventDescription: {},
    runAtLocal: routineNeedsOneShotArm(routine, routine.crons)
      ? defaultArmRunAtLocal(routine.timezone)
      : "",
    modelKey:
      routine.modelProvider && routine.modelId
        ? modelOptionKey(routine.modelProvider, routine.modelId)
        : "",
    thinkingLevel: routine.thinkingLevel ?? "",
    inChat: routine.inChat,
    useComputer: routine.useComputer ?? false,
    watch: watchDraftFromRoutine(routine.watch),
  };
}

/**
 * Whether the draft differs from what the editor opened with: the saved routine, or a blank draft.
 * The suggested run time of a one-time routine is made from the clock each time a draft is built,
 * so it is compared with `openedRunAtLocal`, the value the open draft started with.
 */
export function routineDraftDirty(
  draft: RoutineDraftState,
  editing: Routine | null,
  openedRunAtLocal: string,
): boolean {
  const initial = {
    ...(editing ? draftStateFromRoutine(editing) : emptyRoutineDraftState()),
    runAtLocal: openedRunAtLocal,
  };
  return (Object.keys(initial) as (keyof RoutineDraftState)[]).some(
    (key) => JSON.stringify(draft[key]) !== JSON.stringify(initial[key]),
  );
}
