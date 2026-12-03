import { t } from "@lingui/core/macro";
import type {
  Routine,
  RoutineEventFilters,
  RoutineEventTrigger,
  RoutineEventWhere,
  RoutineWatch,
  RoutineWatchInput,
} from "@rakazo/contracts";
import {
  McpRoutineEventSchema,
  ROUTINE_EVENT_CONTAINS_MAX,
  ROUTINE_EVENT_PHRASE_MAX_LENGTH,
  ROUTINE_EVENT_TRIGGERS,
  ROUTINE_WATCH_DEFAULT_MINUTES,
  RoutineEventContainsSchema,
  RoutineWatchSchema,
  routineEventTriggers,
} from "@rakazo/contracts";
import type { RoutineDraft } from "@rakazo/core";
import {
  draftFromRoutine,
  emptyRoutineDraft,
  isOneShotRoutineCrons,
  routineEventTriggered,
} from "@rakazo/core";
import { modelOptionKey } from "../models/model-catalog";

/** Core's `ROUTINE_DEFAULT_NAME` and `ROUTINE_DEFAULT_PROMPT`, translated. */
export function routineDefaults(): { name: string; prompt: string } {
  return { name: t`Routine`, prompt: t`Check in.` };
}

function toDatetimeLocalValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function defaultArmRunAtLocal(): string {
  return toDatetimeLocalValue(new Date(Date.now() + 60 * 60 * 1000));
}

export function routineNeedsOneShotArm(
  routine: Pick<Routine, "nextRunAt" | "lastRunAt">,
  crons: string[],
) {
  return isOneShotRoutineCrons(crons) && !routine.nextRunAt && !routine.lastRunAt;
}

export type RoutineDraftState = RoutineDraft & {
  webhookEnabled: boolean;
  githubEnabled: boolean;
  messageProvider: string | null;
  /** Each trigger's comma-separated words or phrases; see Routine.eventFilters. */
  eventContains: Partial<Record<RoutineEventTrigger, string>>;
  /** The conditions the draft was opened with, kept whole while a field is untouched. */
  savedEventFilters: RoutineEventFilters;
  /** Each trigger's field conditions; set in chat, removed here. */
  eventWhere: Partial<Record<RoutineEventTrigger, RoutineEventWhere>>;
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

/** Whether outside events start it (webhook, Git, chat app or email), so it can't use the computer. */
export function routineDraftEventTriggered(draft: RoutineDraftState): boolean {
  return routineEventTriggered(draft);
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

/** A trigger's words as its field shows them. */
export function eventContainsText(filters: RoutineEventFilters, trigger: RoutineEventTrigger) {
  return filters[trigger]?.contains?.join(", ") ?? "";
}

/**
 * Each trigger's condition as the api takes it, or the reason one cannot be saved, and whether any
 * was edited. Untouched words are the saved ones, which a phrase set in chat with a comma in it
 * would not survive splitting into. Only triggers the draft still has keep theirs.
 */
export function eventFiltersFromDraft(
  draft: Pick<
    RoutineDraftState,
    | "eventContains"
    | "savedEventFilters"
    | "eventWhere"
    | "webhookEnabled"
    | "githubEnabled"
    | "messageProvider"
    | "emailSenders"
    | "watch"
  >,
): { filters: RoutineEventFilters; edited: boolean } | { error: string } {
  const has = draftEventTriggers(draft);
  const filters: RoutineEventFilters = {};
  let edited = false;
  for (const trigger of ROUTINE_EVENT_TRIGGERS) {
    if (!has[trigger]) continue;
    const saved = draft.savedEventFilters[trigger];
    const savedText = eventContainsText(draft.savedEventFilters, trigger);
    const text = draft.eventContains[trigger] ?? savedText;
    let contains = saved?.contains;
    if (text !== savedText) {
      edited = true;
      const phrases = [
        ...new Set(
          text
            .split(",")
            .map((phrase) => phrase.trim())
            .filter(Boolean),
        ),
      ];
      if (!RoutineEventContainsSchema.safeParse(phrases).success) {
        return {
          error: t`Use up to ${ROUTINE_EVENT_CONTAINS_MAX} words or phrases of at most ${ROUTINE_EVENT_PHRASE_MAX_LENGTH} characters each.`,
        };
      }
      contains = phrases.length ? phrases : undefined;
    }
    const where = draft.eventWhere[trigger] ?? saved?.where;
    const fields = where && Object.keys(where).length ? where : undefined;
    if (Object.keys(fields ?? {}).length !== Object.keys(saved?.where ?? {}).length) edited = true;
    if (contains || fields) {
      filters[trigger] = {
        ...(contains ? { contains } : {}),
        ...(fields ? { where: fields } : {}),
      };
    }
  }
  return { filters, edited };
}

/** The change trigger as the editor holds it: free text until saved. */
export type RoutineWatchDraft = {
  kind: RoutineWatch["kind"];
  /** One path per line. */
  paths: string;
  command: string;
  url: string;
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
    eventContains: {},
    savedEventFilters: {},
    eventWhere: {},
    runAtLocal: "",
    modelKey: "",
    thinkingLevel: "",
    inChat: false,
    useComputer: false,
    watch: null,
  };
}

export function draftStateFromRoutine(routine: Routine): RoutineDraftState {
  return {
    ...draftFromRoutine(routine),
    webhookEnabled: routine.webhookEnabled,
    githubEnabled: routine.githubEnabled,
    messageProvider: routine.messageProvider,
    eventContains: {},
    savedEventFilters: routine.eventFilters,
    eventWhere: {},
    runAtLocal: routineNeedsOneShotArm(routine, routine.crons) ? defaultArmRunAtLocal() : "",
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
