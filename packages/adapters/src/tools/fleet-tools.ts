import type { JobPublisher } from "@rakazo/adapter-kit";
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  CreateGroupInput,
  CreateRoutineInput,
  FLEET_WRITE_TOOL_NAMES,
  GROUP_MEMBER_MAX,
  GROUP_MEMBER_MIN,
  ThinkingLevelSchema,
  TimeZoneSchema,
  UpdateGroupInput,
} from "@rakazo/contracts";
import { redactSecrets } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import type { FleetCardSummary } from "../approvals/approval-ask.js";
import { approvalDetailLength, MAX_APPROVAL_SUMMARY_LENGTH } from "../approvals/approval-ask.js";
import { argumentGiven } from "../bots/update-bot-patch.js";
import { resolveModelChoice } from "../models/model-choice.js";
import type { BotModelChangeDeps } from "../models/model-selection.js";
import { validateBotModelChange } from "../models/model-selection.js";
import {
  hasRoutineEvents,
  NO_ROUTINE_EVENTS,
  resolveRoutineEvents,
  routineEventsView,
  toolEventsFromArg,
} from "../routines/routine-triggers.js";
import {
  CHILD_CHANGED,
  instructionsVersionOf,
  NOT_FOUND,
  refuse,
  resolveBot,
  resolveBots,
  resolveGroup,
  stringList,
  text,
} from "./fleet-actions.js";
import {
  cardName,
  credentialField,
  formatTime,
  invisibleField,
  issueMessage,
  memberNames,
  modelLabel,
  singleLine,
} from "./fleet-format.js";
import {
  compactScheduleInput,
  isScheduleValueProvided,
  resolveScheduleTiming,
  scheduleTimingArgs,
  toolRoutineEnd,
  userTimeZone,
} from "./schedule-tools.js";

export * from "./fleet-actions.js";
export * from "./fleet-format.js";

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

type Member = { id: string; name: string };

const GROUP_SIZE_ERROR = `A group needs ${GROUP_MEMBER_MIN} to ${GROUP_MEMBER_MAX} bots.`;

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

async function prepareCreateGroup(
  deps: FleetPrepareDeps,
  run: FleetRun,
  args: Record<string, unknown>,
  secrets: readonly string[],
): Promise<FleetPrepared> {
  const ids = stringList(args.bot_ids, "bot_ids");
  if (!Array.isArray(ids)) return ids;
  const names = stringList(args.bot_names, "bot_names");
  if (!Array.isArray(names)) return names;
  if (ids.length && names.length) return refuse("Pass bot_ids or bot_names, not both.");
  const requested = ids.length ? ids : names;
  if (new Set(requested).size !== requested.length) {
    return refuse("Each bot can be in the group only once.");
  }
  if (requested.length < GROUP_MEMBER_MIN || requested.length > GROUP_MEMBER_MAX) {
    return refuse(GROUP_SIZE_ERROR);
  }
  const members = await resolveBots(deps.prisma, run, { ids, names });
  if ("error" in members) return members;
  const groupName = singleLine(text(args.name) ?? "");
  const credential = credentialField({ name: groupName }, secrets);
  if (credential) return refuse(credential);
  const parsed = CreateGroupInput.safeParse({
    name: groupName,
    botIds: members.map((member) => member.id),
  });
  if (!parsed.success) return refuse(issueMessage(parsed.error));
  return {
    ok: true,
    canonical: { name: parsed.data.name, botIds: parsed.data.botIds, members },
    summary: {
      title: `Create group “${cardName(parsed.data.name)}”?`,
      lines: [`Members: ${memberNames(members)}`],
    },
  };
}

async function prepareUpdateGroup(
  deps: FleetPrepareDeps,
  run: FleetRun,
  args: Record<string, unknown>,
  secrets: readonly string[],
): Promise<FleetPrepared> {
  const group = await resolveGroup(deps.prisma, run, args);
  if ("error" in group) return group;
  const current: Member[] = group.members
    .filter((member) => member.bot.archivedAt === null)
    .map((member) => ({ id: member.botId, name: member.bot.name }));
  const currentIds = new Set(current.map((member) => member.id));

  const removeIds = stringList(args.remove_bot_ids, "remove_bot_ids");
  if (!Array.isArray(removeIds)) return removeIds;
  const requestedAdds = stringList(args.add_bot_ids, "add_bot_ids");
  if (!Array.isArray(requestedAdds)) return requestedAdds;
  const removed = current.filter((member) => removeIds.includes(member.id));
  const notMember = removeIds.find((id) => !currentIds.has(id));
  if (notMember) return refuse(`Bot "${notMember}" is not in group "${singleLine(group.name)}".`);
  if (run.groupId === group.id && removeIds.includes(run.botId)) {
    return refuse("You cannot remove yourself from the group you are running in.");
  }

  const addIds = requestedAdds.filter((id) => !currentIds.has(id));
  const added = addIds.length ? await resolveBots(deps.prisma, run, { ids: addIds }) : [];
  if ("error" in added) return added;

  const typedName = text(args.name);
  const nextName = typedName === undefined ? undefined : singleLine(typedName);
  const credential = credentialField({ name: nextName }, secrets);
  if (credential) return refuse(credential);
  const renamed = nextName !== undefined && nextName !== group.name;
  if (!renamed && !added.length && !removed.length) return refuse("Nothing to change.");

  const next = [...current.filter((member) => !removeIds.includes(member.id)), ...added];
  if (next.length < GROUP_MEMBER_MIN || next.length > GROUP_MEMBER_MAX) {
    return refuse(GROUP_SIZE_ERROR);
  }
  const membershipChanged = added.length > 0 || removed.length > 0;
  const parsed = UpdateGroupInput.safeParse({
    groupId: group.id,
    ...(renamed ? { name: nextName } : {}),
    ...(membershipChanged ? { botIds: next.map((member) => member.id) } : {}),
    expectedBotIds: current.map((member) => member.id),
  });
  if (!parsed.success) return refuse(issueMessage(parsed.error));

  const lines: string[] = [];
  if (parsed.data.name !== undefined) lines.push(`Rename to “${singleLine(parsed.data.name)}”`);
  if (added.length) lines.push(`Add: ${memberNames(added)}`);
  if (removed.length) lines.push(`Remove: ${memberNames(removed)}`);
  return {
    ok: true,
    canonical: {
      groupId: group.id,
      groupName: group.name,
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      expectedBotIds: parsed.data.expectedBotIds ?? [],
      ...(parsed.data.botIds ? { botIds: parsed.data.botIds } : {}),
      added,
      removed,
    },
    summary: { title: `Update group “${cardName(group.name)}”?`, lines },
  };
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
      provider: chosen?.provider ?? null,
      model: chosen?.model ?? null,
      thinkingLevel: thinkingLevel ?? null,
      current: previous,
    },
  );
  if (!validated.ok) return refuse(validated.error);
  // Leaving the level out resets it to the default, so that is a change when one was set.
  if (
    validated.provider === previous.provider &&
    validated.model === previous.model &&
    (thinkingLevel ?? null) === previous.thinkingLevel
  ) {
    return refuse("That bot already uses this model.");
  }
  const lines = [
    `From: ${modelLabel(previous.provider, previous.model)}`,
    `To: ${modelLabel(validated.provider, validated.model)}`,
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
      provider: validated.provider,
      model: validated.model,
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
    ? [
        `Starts on ${Object.entries(events)
          .map(([key, value]) => (value === true ? key : `${key} ${value}`))
          .join(", ")}`,
      ]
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
