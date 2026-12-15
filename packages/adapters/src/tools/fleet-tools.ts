import type { AdapterContext, JobPublisher } from "@rakazo/adapter-kit";
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  CreateRoutineInput,
  FLEET_WRITE_TOOL_NAMES,
  isAttachmentImageMimeType,
  ThinkingLevelSchema,
  TimeZoneSchema,
} from "@rakazo/contracts";
import {
  ClientError,
  messagingProviderNamed,
  ONCE_ROUTINE_CRON,
  redactSecrets,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  artifactVisibilityFilters,
  commitBotUpdate,
  InstructionConflictError,
  isRecordNotFound,
  ModelLockedError,
  readSpacePolicy,
  storedMessageBlocks,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { FleetCardSummary } from "../approvals/approval-ask.js";
import { approvalDetailLength, MAX_APPROVAL_SUMMARY_LENGTH } from "../approvals/approval-ask.js";
import { attachedImageArtifactIds, resolveUpdateBotAvatar } from "../bots/bot-avatar.js";
import { argumentGiven, parseUpdateBotPatch } from "../bots/update-bot-patch.js";
import { asRecord } from "../integrations/connector-http.js";
import { resolveModelChoice } from "../models/model-choice.js";
import { assertInboundBotModel } from "../models/model-roles.js";
import type { BotModelChangeDeps } from "../models/model-selection.js";
import { validateBotModelChange } from "../models/model-selection.js";
import { routineEndInZone } from "../routines/routine-end.js";
import {
  hasRoutineEvents,
  NO_ROUTINE_EVENTS,
  resolveRoutineEvents,
  routineEventsInWords,
  routineEventsView,
  toolEventsFromArg,
} from "../routines/routine-triggers.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { actorOf, NOT_FOUND, resolveBot, unmanagedBotRefusal } from "./fleet/fleet-access.js";
import {
  cardName,
  credentialField,
  invisibleField,
  issueMessage,
  refuse,
  singleLine,
  text,
} from "./fleet/fleet-fields.js";
import { prepareCreateGroup, prepareUpdateGroup } from "./fleet/fleet-groups.js";
import { instructionsVersionOf, modelLabel } from "./fleet/fleet-list.js";
import type { ScheduleToolDeps } from "./schedule-tools.js";
import {
  compactScheduleInput,
  createScheduleFromTool,
  eventsResult,
  isScheduleValueProvided,
  resolveScheduleTiming,
  scheduleTimingArgs,
  toolRoutineEnd,
  userTimeZone,
} from "./schedule-tools.js";
import { describeRoutineTiming } from "./schedule-update-view.js";

export { actorOf, NOT_FOUND, resolveBot, unmanagedBotRefusal } from "./fleet/fleet-access.js";
export { cardName, credentialField, invisibleField } from "./fleet/fleet-fields.js";
export { createFleetGroup, organizeBot, updateFleetGroup } from "./fleet/fleet-groups.js";
export {
  botModelLabel,
  type FleetListing,
  instructionsVersionOf,
  listFleet,
  modelLabel,
} from "./fleet/fleet-list.js";

/** The fleet writes resolved up front so an approval card can show what will run. */
export type FleetApprovalToolName = Exclude<
  (typeof FLEET_WRITE_TOOL_NAMES)[number],
  "organize_bot"
>;

export function isFleetApprovalTool(name: string): name is FleetApprovalToolName {
  return name !== "organize_bot" && (FLEET_WRITE_TOOL_NAMES as readonly string[]).includes(name);
}

/** All scope comes from the run; no tool argument may name a space or user. */
export type FleetRun = {
  spaceId: string;
  userId: string;
  botId: string;
  groupId: string | null;
  /** The thread the run is in; fleet events for the caller land here. */
  threadId: string;
  runId: string;
};

export type FleetDeps = {
  prisma: PrismaClient;
  events: Pick<ThreadEvents, "append" | "notify">;
  jobs: Pick<JobPublisher, "cancel">;
};

export type FleetPrepareDeps = {
  prisma: PrismaClient;
  /** Where this server receives mail, if it does; an email trigger needs it. */
  inboundEmailDomain?: string;
  modelChange: Omit<BotModelChangeDeps, "prisma">;
};

export type FleetPrepared =
  | { ok: true; canonical: Record<string, unknown>; summary: FleetCardSummary }
  | { ok: false; error: string };

/**
 * Resolve everything the model could vary before the effect is recorded. The canonical request
 * is what the card shows, what the effect stores and what replay runs, so a rename or a
 * membership change while the card waits cannot change what was approved.
 */
export async function prepareFleetRequest(
  deps: FleetPrepareDeps,
  run: FleetRun,
  name: FleetApprovalToolName,
  args: Record<string, unknown>,
  secrets: readonly string[] = [],
): Promise<FleetPrepared> {
  const prepared = await prepareByTool(deps, run, name, args, secrets);
  // The card must show the whole request as rendered, after redaction; one that would be cut off
  // is refused instead.
  if (
    prepared.ok &&
    (redactSecrets(prepared.summary.title, [...secrets]).length > MAX_APPROVAL_SUMMARY_LENGTH ||
      redactSecrets(prepared.summary.lines.join("\n"), [...secrets]).length >
        approvalDetailLength(name))
  ) {
    return refuse("This request is too long to show on the approval card. Shorten it.");
  }
  return prepared;
}

function prepareByTool(
  deps: FleetPrepareDeps,
  run: FleetRun,
  name: FleetApprovalToolName,
  args: Record<string, unknown>,
  secrets: readonly string[],
): Promise<FleetPrepared> {
  switch (name) {
    case "create_group":
      return prepareCreateGroup(deps, run, args, secrets);
    case "update_group":
      return prepareUpdateGroup(deps, run, args, secrets);
    case "set_child_instructions":
      return prepareChildInstructions(deps, run, args, secrets);
    case "set_child_bot_model":
      return prepareChildModel(deps, run, args);
    case "create_child_routine":
      return prepareChildRoutine(deps, run, args, secrets);
  }
}

async function prepareChildModel(
  deps: FleetPrepareDeps,
  run: FleetRun,
  args: Record<string, unknown>,
): Promise<FleetPrepared> {
  const provider = text(args.provider);
  const model = text(args.model);
  const thinkingLevel = text(args.thinking_level);
  const clear = args.clear === true;
  if (clear && (provider || model)) {
    return refuse("Pass either clear: true or model, not both.");
  }
  if (!clear && !model) return refuse("Pass model, or clear: true.");
  // A model without catalog levels skips the shared check, so the level must be a real one first.
  if (thinkingLevel && !ThinkingLevelSchema.safeParse(thinkingLevel).success) {
    return refuse(`Thinking level must be one of: ${ThinkingLevelSchema.options.join(", ")}`);
  }

  const child = await resolveBot(deps.prisma, run, args);
  if ("error" in child) return child;
  const unmanaged = await unmanagedBotRefusal(deps.prisma, run, child);
  if (unmanaged) return refuse(unmanaged.error);
  const locked = (await readSpacePolicy(deps.prisma, run.spaceId)).model;
  if (model && locked) return refuse(new ModelLockedError().message);
  const previous = {
    provider: child.modelProvider,
    model: child.modelId,
    thinkingLevel: child.thinkingLevel ?? null,
  };
  const chosen = model
    ? await resolveModelChoice({ prisma: deps.prisma, ...deps.modelChange }, run, {
        model,
        provider,
        preferredProvider: child.modelProvider,
      })
    : undefined;
  if (chosen && !chosen.ok) return refuse(chosen.error);
  const validated = await validateBotModelChange(
    { prisma: deps.prisma, ...deps.modelChange },
    {
      userId: run.userId,
      spaceId: run.spaceId,
      ...lockedModelCheck(locked, chosen?.provider ?? null, chosen?.model ?? null, previous),
      thinkingLevel: thinkingLevel ?? null,
    },
  );
  if (!validated.ok) return refuse(validated.error);
  // Under a lock the bot follows the Space's model, which the level was checked against.
  const next = locked ? { provider: null, model: null } : validated;
  // Leaving the level out resets it to the default, so that is a change when one was set.
  if (
    next.provider === previous.provider &&
    next.model === previous.model &&
    (thinkingLevel ?? null) === previous.thinkingLevel
  ) {
    return refuse("That bot already uses this model.");
  }
  const lines = [
    `From: ${modelLabel(previous.provider, previous.model)}`,
    `To: ${modelLabel(next.provider, next.model)}`,
  ];
  if (thinkingLevel) lines.push(`Thinking: ${thinkingLevel}`);
  // The change resets a level the owner set; the card says so.
  else if (child.thinkingLevel) lines.push("Thinking: Default");
  return {
    ok: true,
    canonical: {
      botId: child.id,
      botName: child.name,
      previous,
      provider: next.provider,
      model: next.model,
      ...(thinkingLevel ? { thinkingLevel } : {}),
    },
    summary: { title: `Change the model of ${cardName(child.name)}?`, lines },
  };
}

async function prepareChildRoutine(
  deps: FleetPrepareDeps,
  run: FleetRun,
  args: Record<string, unknown>,
  secrets: readonly string[],
): Promise<FleetPrepared> {
  const typedName = text(args.name);
  const name = typedName === undefined ? undefined : singleLine(typedName);
  // Collapse blank-line padding so the stored prompt and the card read the same.
  const prompt = text(args.prompt)?.replace(/\n\s*\n(\s*\n)+/g, "\n\n");
  if (!name) return refuse("name is required.");
  if (!prompt) return refuse("prompt is required.");
  const credential = credentialField({ name, prompt }, secrets);
  if (credential) return refuse(credential);
  const hidden = invisibleField({ prompt });
  if (hidden) return refuse(hidden);
  const namedRoutine = CreateRoutineInput.shape.name.safeParse(name);
  if (!namedRoutine.success) return refuse(`name: ${issueMessage(namedRoutine.error)}`);
  const namedTimezone = text(args.timezone);
  const timezone = namedTimezone ?? (await userTimeZone(deps.prisma, run.userId));
  if (!TimeZoneSchema.safeParse(timezone).success) {
    return refuse(`Unknown timezone "${timezone}". Use an IANA name like Europe/Paris.`);
  }
  const timing = compactScheduleInput(scheduleTimingArgs(args));
  const on = argumentGiven(args.on) ? toolEventsFromArg(args.on) : undefined;
  if (on && "error" in on) return refuse(on.error);
  const asksEvents = Boolean(on && (on.on.webhook || on.on.git || on.on.chat || on.on.email));
  const eventsOnly = asksEvents && Object.keys(timing).length === 0;
  const resolved = eventsOnly ? undefined : resolveScheduleTiming(timing, timezone);
  if (resolved && !resolved.ok) return refuse(resolved.error);
  if (asksEvents && resolved?.oneShot) return refuse("A one-time schedule takes no events (on).");
  const end = toolRoutineEnd(
    isScheduleValueProvided(args.endAt) ? String(args.endAt) : undefined,
    timezone,
    {
      crons: resolved ? [resolved.cron] : [],
      watch: null,
      nextRunAt: resolved?.nextRunAt ?? null,
      events: asksEvents,
    },
  );
  if ("error" in end) return refuse(end.error);

  const child = await resolveBot(deps.prisma, run, args);
  if ("error" in child) return child;
  if (!child.thread) return refuse("That bot has no thread.");
  // Checked before the card too, so the owner is never asked to approve what cannot be saved.
  const checked =
    on && asksEvents
      ? await resolveRoutineEvents(deps, child, run.userId, on.on)
      : { ok: true as const, events: NO_ROUTINE_EVENTS };
  if ("error" in checked) return refuse(checked.error);
  const events = routineEventsView(checked.events);
  const eventLine = hasRoutineEvents(checked.events)
    ? [`Starts on ${routineEventsInWords(events)}`]
    : [];

  const when = resolved ? formatTime(resolved.nextRunAt, timezone) : "";
  return {
    ok: true,
    canonical: {
      botId: child.id,
      botName: child.name,
      threadId: child.thread.id,
      name,
      prompt,
      timezone,
      // A zone the bot did not name is the account's, re-read when the approved routine
      // is created, so a zone change between approval and creation does not strand the
      // routine in the old zone.
      ...(namedTimezone === undefined ? { timezoneFromAccount: true } : {}),
      // A one-shot keeps its absolute time so a delay is not measured again at approval,
      // and a delayed repeat keeps its first run. Only events start a routine without one.
      schedule: !resolved
        ? {}
        : resolved.oneShot
          ? { runAt: resolved.nextRunAt.toISOString() }
          : {
              cron: resolved.cron,
              ...(isScheduleValueProvided(args.startAt)
                ? { startAt: resolved.nextRunAt.toISOString() }
                : {}),
            },
      ...(end.endsAt ? { endAt: end.endsAt.toISOString() } : {}),
      ...(hasRoutineEvents(checked.events) ? { on: events } : {}),
    },
    summary: {
      title: `Schedule “${cardName(name)}” for ${cardName(child.name)}?`,
      lines: [
        ...(!resolved
          ? []
          : [
              resolved.oneShot
                ? `Runs at ${when}`
                : `Repeats ${singleLine(resolved.cron)}, next at ${when}`,
            ]),
        ...(end.endsAt ? [`Ends ${formatTime(end.endsAt, timezone)}`] : []),
        ...eventLine,
        `Prompt: ${prompt}`,
      ],
    },
  };
}

async function prepareChildInstructions(
  deps: FleetPrepareDeps,
  run: FleetRun,
  args: Record<string, unknown>,
  secrets: readonly string[],
): Promise<FleetPrepared> {
  const instructions = text(args.instructions) ? (args.instructions as string) : undefined;
  const expectedVersion = text(args.expected_version);
  if (instructions === undefined) return refuse("instructions is required.");
  if (!expectedVersion) return refuse("Pass expected_version from list_fleet.");
  if (instructions.length > BOT_INSTRUCTIONS_MAX_LENGTH) {
    return refuse(`instructions must be at most ${BOT_INSTRUCTIONS_MAX_LENGTH} characters.`);
  }
  const credential = credentialField({ instructions }, secrets);
  if (credential) return refuse(credential);
  const hidden = invisibleField({ instructions });
  if (hidden) return refuse(hidden);
  const child = await resolveBot(deps.prisma, run, args);
  if ("error" in child) return child;
  if (!child.thread) return refuse(NOT_FOUND);
  const unmanaged = await unmanagedBotRefusal(deps.prisma, run, child);
  if (unmanaged) return refuse(unmanaged.error);
  const current = await deps.prisma.bot.findUniqueOrThrow({
    where: { id: child.id },
    select: { instructions: true, instructionHistory: true },
  });
  if (instructionsVersionOf(current) !== expectedVersion) return refuse(CHILD_CHANGED);
  return {
    ok: true,
    canonical: {
      botId: child.id,
      botName: child.name,
      instructions,
      expectedVersion,
      previousLength: current.instructions.length,
      length: instructions.length,
    },
    summary: {
      title: `Replace the instructions of ${cardName(child.name)}?`,
      lines: [
        `Old length: ${current.instructions.length} characters`,
        `New length: ${instructions.length} characters`,
        "",
        instructions,
      ],
    },
  };
}

const CHILD_CHANGED = "child changed; read it again with list_fleet";

/** Replace the approved child's instructions, checking ownership and the version again. */
export async function setChildInstructions(
  deps: Pick<FleetDeps, "prisma" | "events">,
  run: FleetRun,
  canonical: Record<string, unknown>,
): Promise<{ ok: true; botId: string; name: string; length: number } | { error: string }> {
  const instructions =
    typeof canonical.instructions === "string" ? canonical.instructions : undefined;
  const expectedVersion = text(canonical.expectedVersion);
  if (!instructions || !expectedVersion) return { error: "The approved change is incomplete." };
  const child = await resolveBot(deps.prisma, run, { bot_id: canonical.botId });
  if ("error" in child) return { error: child.error };
  if (!child.thread) return { error: NOT_FOUND };
  const unmanaged = await unmanagedBotRefusal(deps.prisma, run, child);
  if (unmanaged) return unmanaged;
  const current = await deps.prisma.bot.findUniqueOrThrow({
    where: { id: child.id },
    select: { instructions: true, instructionHistory: true },
  });
  if (instructionsVersionOf(current) !== expectedVersion) return { error: CHILD_CHANGED };
  const caller = await deps.prisma.bot.findUnique({
    where: { id: run.botId },
    select: { name: true },
  });
  try {
    await commitBotUpdate({
      prisma: deps.prisma,
      notify: (threadId, seq) => deps.events.notify(threadId, seq),
      spaceId: run.spaceId,
      threadId: child.thread.id,
      botId: child.id,
      emitBotUpdated: true,
      actor: actorOf(run),
      data: { instructions },
      expectedInstructions: current.instructions,
      reason: `Updated by ${singleLine(caller?.name ?? "a bot")}`,
    });
  } catch (error) {
    if (error instanceof InstructionConflictError) return { error: CHILD_CHANGED };
    if (error instanceof ClientError) return { error: error.message };
    throw error;
  }
  return { ok: true, botId: child.id, name: singleLine(child.name), length: instructions.length };
}

/** Under a Space lock only a level is checked, against the locked model, as a bot's own edit is. */
function lockedModelCheck(
  locked: { provider: string; modelId: string } | null,
  provider: string | null,
  model: string | null,
  current: { provider: string | null; model: string | null },
) {
  if (!locked) return { provider, model, current };
  const lockedModel = { provider: locked.provider, model: locked.modelId };
  return { ...lockedModel, current: lockedModel };
}

/** Apply the approved model, checking the child and the model again: either may have changed. */
export async function setChildBotModel(
  deps: FleetPrepareDeps & Pick<FleetDeps, "events">,
  run: FleetRun,
  canonical: Record<string, unknown>,
): Promise<
  | {
      ok: true;
      botId: string;
      name: string;
      provider: string | null;
      model: string | null;
      thinkingLevel: string | null;
    }
  | { error: string }
> {
  const child = await resolveBot(deps.prisma, run, { bot_id: canonical.botId });
  if ("error" in child) return { error: child.error };
  if (!child.thread) return { error: NOT_FOUND };
  const unmanaged = await unmanagedBotRefusal(deps.prisma, run, child);
  if (unmanaged) return unmanaged;
  const previous = asRecord(canonical.previous);
  if (
    (previous?.provider ?? null) !== child.modelProvider ||
    (previous?.model ?? null) !== child.modelId ||
    (previous?.thinkingLevel ?? null) !== (child.thinkingLevel ?? null)
  ) {
    return { error: "That bot's model changed since you approved; ask again." };
  }
  const locked = (await readSpacePolicy(deps.prisma, run.spaceId)).model;
  const provider = text(canonical.provider) ?? null;
  const model = text(canonical.model) ?? null;
  if (locked && (provider || model)) return { error: new ModelLockedError().message };
  const validated = await validateBotModelChange(
    { prisma: deps.prisma, ...deps.modelChange },
    {
      userId: run.userId,
      spaceId: run.spaceId,
      ...lockedModelCheck(locked, provider, model, {
        provider: child.modelProvider,
        model: child.modelId,
      }),
      thinkingLevel: text(canonical.thinkingLevel) ?? null,
    },
  );
  if (!validated.ok) return { error: validated.error };
  const next = locked ? { provider: null, model: null } : validated;
  try {
    await commitBotUpdate({
      validatedCli: validated.validatedCli,
      checkInboundModel: assertInboundBotModel,
      prisma: deps.prisma,
      notify: (threadId, seq) => deps.events.notify(threadId, seq),
      spaceId: run.spaceId,
      threadId: child.thread.id,
      botId: child.id,
      emitBotUpdated: true,
      actor: actorOf(run),
      expectedSettings: {
        modelProvider: child.modelProvider,
        modelId: child.modelId,
        thinkingLevel: child.thinkingLevel ?? null,
      },
      data: {
        modelProvider: next.provider,
        modelId: next.model,
        thinkingLevel: validated.thinkingLevel,
      },
    });
  } catch (error) {
    if (isRecordNotFound(error))
      return { error: "That bot's model changed since you approved; ask again." };
    if (error instanceof ClientError) return { error: error.message };
    throw error;
  }
  return {
    ok: true,
    botId: child.id,
    name: singleLine(child.name),
    provider: next.provider,
    model: next.model,
    thinkingLevel: validated.thinkingLevel,
  };
}

/** Schedule the approved routine in the child's thread, or return the identical one. */
export async function createChildRoutine(
  deps: ScheduleToolDeps,
  run: FleetRun,
  canonical: Record<string, unknown>,
) {
  const typedName = text(canonical.name);
  const name = typedName === undefined ? undefined : singleLine(typedName);
  const prompt = text(canonical.prompt);
  const timezone = text(canonical.timezone) ?? "UTC";
  const schedule = asRecord(canonical.schedule);
  if (!name || !prompt || !schedule) return { error: "The approved routine is incomplete." };
  const child = await resolveBot(deps.prisma, run, { bot_id: canonical.botId });
  if ("error" in child) return { error: child.error };
  if (!child.thread || child.thread.id !== canonical.threadId) return { error: NOT_FOUND };

  const on = asRecord(canonical.on);
  const read = on ? toolEventsFromArg(on) : undefined;
  const approved = read && "on" in read ? read.on : undefined;
  // The approved app, as the bot is linked now: a routine for an app it was linked to before
  // is not the approved one.
  const linked = approved?.chat
    ? await deps.prisma.messagingIdentity.findUnique({
        where: { botId_userId: { botId: child.id, userId: child.userId } },
        select: { provider: true },
      })
    : null;
  // A chat app the bot no longer links matches nothing (""), and creation then refuses it.
  const chatProvider = approved?.chat
    ? ((linked && messagingProviderNamed(approved.chat, [linked.provider])) ?? "")
    : null;
  const runAt = text(schedule.runAt);
  const cron = runAt ? ONCE_ROUTINE_CRON : text(schedule.cron);
  if (!cron && !on) return { error: "The approved routine is incomplete." };
  // A zone that came from the account is re-read under the account lock at creation,
  // not replayed from the approval. The identical-routine lookup filters on the
  // account's current zone for such routines — the move keeps them on it — instead of
  // the approval's zone, which would miss a routine created or moved since, or no zone
  // at all, which would also match an unrelated pinned routine.
  const pinnedTimezone = canonical.timezoneFromAccount === true ? undefined : timezone;
  const replayTimezone =
    pinnedTimezone === undefined ? await userTimeZone(deps.prisma, run.userId) : pinnedTimezone;
  const endAt = text(canonical.endAt);
  const existing = await deps.prisma.routine.findFirst({
    where: {
      spaceId: run.spaceId,
      userId: run.userId,
      botId: child.id,
      threadId: child.thread.id,
      name,
      prompt,
      timezone: replayTimezone,
      crons: { equals: cron ? [cron] : [] },
      active: true,
      ...(runAt ? { nextRunAt: new Date(runAt) } : {}),
      endsAt: endAt ? routineEndInZone(new Date(endAt), timezone, replayTimezone) : null,
      // The identical routine has the approved events too, so a retry returns it instead of a
      // twin. A bot links one chat app, so any chat event on it is the approved one.
      webhookEnabled: approved?.webhook === true,
      githubEnabled: approved?.git === true,
      messageProvider: chatProvider,
      emailSenders: approved?.email ?? null,
      eventFilters: { equals: approved?.filters ?? {} },
    },
    select: {
      id: true,
      name: true,
      crons: true,
      nextRunAt: true,
      webhookEnabled: true,
      githubEnabled: true,
      messageProvider: true,
      emailSenders: true,
      eventFilters: true,
      timezone: true,
      endsAt: true,
    },
  });
  const target = { botId: child.id, botName: singleLine(child.name) };
  if (existing) {
    return {
      ok: true as const,
      routineId: existing.id,
      name: singleLine(existing.name),
      cron: existing.crons[0],
      nextRunAt: existing.nextRunAt?.toISOString() ?? null,
      oneShot: Boolean(runAt),
      ...(existing.endsAt ? { endAt: describeRoutineTiming(existing).endAt } : {}),
      ...eventsResult(existing),
      ...target,
    };
  }
  const created = await createScheduleFromTool(deps, {
    spaceId: run.spaceId,
    botId: run.botId,
    userId: run.userId,
    threadId: run.threadId,
    target: { botId: child.id, threadId: child.thread.id },
    name,
    prompt,
    ...(pinnedTimezone === undefined ? {} : { timezone: pinnedTimezone }),
    schedule,
    ...(on ? { on } : {}),
    ...(endAt ? { endAt, endTimezone: timezone } : {}),
  });
  return "error" in created ? created : { ...created, ...target };
}

function formatTime(date: Date, timezone: string): string {
  const local = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
  return `${local} ${timezone}`;
}

/** Reads an image artifact of the space as bytes, or null when it is missing or not an image. */
export function spaceImageLoader(
  deps: Pick<ExecutorDeps, "prisma" | "artifacts">,
  spaceId: string,
  context: AdapterContext,
  userId?: string,
) {
  return async (id: string) => {
    if (!deps.artifacts) return null;
    const actorUserId = userId ?? context.userId;
    const visibility = actorUserId
      ? await artifactVisibilityFilters(deps.prisma, { spaceId, userId: actorUserId })
      : [];
    const row = await deps.prisma.artifact.findFirst({
      where: { id, spaceId, ...(visibility.length ? { AND: visibility } : {}) },
      select: { mimeType: true, storageKey: true },
    });
    if (!row || !isAttachmentImageMimeType(row.mimeType)) return null;
    try {
      return await deps.artifacts.get(row.storageKey, context);
    } catch {
      return null;
    }
  };
}

/** update_bot on the calling bot's own profile. */
export async function updateOwnBotFromTool(
  deps: ExecutorDeps,
  run: { id: string; spaceId: string; userId: string; sourceMessageId: string | null },
  threadId: string,
  bot: { id: string; name: string },
  args: Record<string, unknown>,
  context: AdapterContext,
) {
  const parsed = parseUpdateBotPatch(args);
  if ("error" in parsed) return parsed;
  const patch = parsed.patch;
  const wantsImage = args.artifact_id !== undefined || args.use_attached_image === true;
  let sourceImageArtifactIds: string[] = [];
  if (wantsImage && run.sourceMessageId) {
    const source = await deps.prisma.message.findUnique({
      where: { id: run.sourceMessageId },
      select: { id: true, blocks: true, threadId: true },
    });
    if (source?.threadId === threadId) {
      sourceImageArtifactIds = attachedImageArtifactIds(storedMessageBlocks(source));
    }
  }
  const avatar = await resolveUpdateBotAvatar({
    color: args.color,
    artifactId: args.artifact_id,
    useAttachedImage: args.use_attached_image,
    sourceImageArtifactIds,
    loadArtifact: spaceImageLoader(deps, run.spaceId, context, run.userId),
  });
  if ("error" in avatar && avatar.error !== "missing") {
    return { error: avatar.error };
  }
  if ("color" in avatar) patch.color = avatar.color;
  if (Object.keys(patch).length === 0) {
    return {
      error:
        "Provide at least one of name, description, notifyOnFinish, color, artifact_id, or use_attached_image.",
    };
  }
  const updated = await deps.prisma.bot.update({
    where: { id: bot.id },
    data: patch,
    select: {
      id: true,
      name: true,
      description: true,
      color: true,
      notifyOnFinish: true,
      dailyCheckIns: true,
    },
  });
  try {
    await deps.events.append({
      spaceId: run.spaceId,
      threadId: threadId,
      botId: bot.id,
      runId: run.id,
      type: "bot.updated",
      payload: {
        botId: updated.id,
        name: updated.name,
        description: updated.description,
      },
    });
  } catch (error) {
    getLogger().error("bot.updated notification", error);
  }
  return {
    ok: true,
    botId: updated.id,
    name: updated.name,
    description: updated.description,
    avatar: updated.color.startsWith("data:image/") ? "image" : updated.color,
    notifyOnFinish: updated.notifyOnFinish,
    dailyCheckIns: updated.dailyCheckIns,
  };
}
