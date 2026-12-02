import type { Actor, Group } from "@rakazo/contracts";
import {
  BotSectionName,
  CreateGroupInput,
  GROUP_MEMBER_MIN,
  UpdateGroupInput,
} from "@rakazo/contracts";
import { messagingProviderNamed, ONCE_ROUTINE_CRON } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  commitBotUpdate,
  createGroupRepos,
  createRepos,
  groupVisibleWhere,
  InstructionConflictError,
  IsolationError,
  isRecordNotFound,
  lockSpaceGroup,
  SpaceDeletionInProgressError,
  sameAudience,
  sameAudienceWhere,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { createdByWhere, managedBotsWhere } from "../bots/child-bots.js";
import { stopCancelledGroupRuns } from "../computers/computer-idle.js";
import { asRecord } from "../integrations/connector-http.js";
import { chatSpeakers } from "../messaging/chat-speakers.js";
import { validateBotModelChange } from "../models/model-selection.js";
import { routineEndInZone } from "../routines/routine-end.js";
import type { ScheduleToolDeps } from "./schedule-tools.js";
import { createScheduleFromTool, eventsResult, userTimeZone } from "./schedule-tools.js";
import { describeRoutineTiming } from "./schedule-update-view.js";

/** The fleet writes resolved up front so an approval card can show what will run. */

import { botModelLabel, credentialField, issueMessage, singleLine } from "./fleet-format.js";
import type { FleetDeps, FleetPrepareDeps, FleetRun } from "./fleet-tools.js";

type Member = { id: string; name: string };
type Refusal = { ok: false; error: string };

const FLEET_BOT_LIMIT = 200;
const FLEET_GROUP_LIMIT = 100;
const FLEET_SECTION_LIMIT = 100;
const FLEET_ROSTER_MAX_LENGTH = 60_000;
const GROUP_PAGE_SIZE = 200;
export const NOT_FOUND = "That bot or group is no longer available. Call list_fleet and try again.";

type FleetBot = {
  id: string;
  name: string;
  description: string;
  section: string | null;
  pinned: boolean;
  createdByMe: boolean;
  /** As update_bot's own read shows it; a bot on the space default is marked "(default)". */
  model: string;
  /** "default" when the bot follows the space's default thinking level. */
  thinkingLevel: string;
};
type FleetGroup = {
  id: string;
  name: string;
  members: Member[];
  section: string | null;
  pinned: boolean;
};
export type FleetListing = {
  bots: FleetBot[];
  groups: FleetGroup[];
  sections: string[];
  truncated: boolean;
  /** With `bot_id`: what an instruction edit must start from. */
  bot?: { id: string; name: string; instructions: string; instructionsVersion: string };
};

/** The version an instruction edit must echo back: the newest history entry, or "initial". */
export function instructionsVersionOf(bot: { instructionHistory: unknown }): string {
  const head = Array.isArray(bot.instructionHistory) ? bot.instructionHistory[0] : undefined;
  const id = head && typeof head === "object" ? (head as { id?: unknown }).id : undefined;
  return typeof id === "string" ? id : "initial";
}

export async function listFleet(
  deps: FleetPrepareDeps,
  run: FleetRun,
  args: { bot_id?: unknown },
): Promise<FleetListing | { error: string }> {
  const { prisma } = deps;
  let detail: FleetListing["bot"];
  if (text(args.bot_id)) {
    const child = await resolveBot(prisma, run, { bot_id: args.bot_id });
    if ("error" in child) return { error: child.error };
    const row = await prisma.bot.findUniqueOrThrow({
      where: { id: child.id },
      select: { instructions: true, instructionHistory: true },
    });
    detail = {
      id: child.id,
      name: singleLine(child.name),
      instructionsVersion: instructionsVersionOf(row),
      instructions: row.instructions,
    };
  }
  if (detail) return { bot: detail, bots: [], groups: [], sections: [], truncated: false };
  const [bots, groups, sections, fallback] = await Promise.all([
    prisma.bot.findMany({
      where: await activeBotsWhere(prisma, run),
      select: {
        id: true,
        name: true,
        description: true,
        pinned: true,
        section: { select: { name: true } },
        modelProvider: true,
        modelId: true,
        thinkingLevel: true,
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: FLEET_BOT_LIMIT + 1,
    }),
    visibleGroups(prisma, run),
    prisma.botSection.findMany({
      where: { spaceId: run.spaceId },
      select: { name: true },
      orderBy: { position: "asc" },
      take: FLEET_SECTION_LIMIT + 1,
    }),
    deps.modelChange.defaultModel(),
  ]);
  const listedBots = bots.slice(0, FLEET_BOT_LIMIT);
  // Only the listed bots need the creator flag, so this read is bounded by the bot cap.
  const children = await prisma.bot.findMany({
    where: {
      ...createdByWhere({ botId: run.botId, spaceId: run.spaceId }),
      archivedAt: null,
      id: { in: listedBots.map((bot) => bot.id) },
    },
    select: { id: true },
  });
  const childIds = new Set(children.map((child) => child.id));
  const listing: FleetListing = {
    bots: listedBots.map((bot) => ({
      id: bot.id,
      name: singleLine(bot.name),
      description: bot.description,
      section: bot.section ? singleLine(bot.section.name) : null,
      pinned: bot.pinned,
      createdByMe: childIds.has(bot.id),
      // Everyone's model in one read, so nobody has to ask each bot to inspect itself.
      model: botModelLabel(bot, fallback),
      thinkingLevel: bot.thinkingLevel ?? "default",
    })),
    groups: groups.slice(0, FLEET_GROUP_LIMIT),
    sections: sections.slice(0, FLEET_SECTION_LIMIT).map((section) => singleLine(section.name)),
    truncated:
      bots.length > FLEET_BOT_LIMIT ||
      groups.length > FLEET_GROUP_LIMIT ||
      sections.length > FLEET_SECTION_LIMIT,
  };
  let remaining =
    FLEET_ROSTER_MAX_LENGTH -
    JSON.stringify({ bots: [], groups: [], sections: [], truncated: false }).length;
  for (const rows of [listing.bots, listing.groups, listing.sections]) {
    let kept = 0;
    for (const row of rows) {
      const length = JSON.stringify(row).length + 1;
      if (length > remaining) break;
      remaining -= length;
      kept += 1;
    }
    if (kept < rows.length) {
      rows.splice(kept);
      listing.truncated = true;
    }
  }
  return listing;
}

/**
 * Up to one group past the cap of the groups the sidebar shows. A group left with too few active
 * members is hidden there, so it is skipped here and never counts toward the cap.
 */
async function visibleGroups(prisma: PrismaClient, run: FleetRun): Promise<FleetGroup[]> {
  const visible: FleetGroup[] = [];
  let cursor: string | undefined;
  const reachable = await reachableGroupsWhere(prisma, run);
  for (;;) {
    const page = await prisma.chatGroup.findMany({
      where: { spaceId: run.spaceId, archivedAt: null, ...reachable },
      select: {
        id: true,
        name: true,
        pinned: true,
        section: { select: { name: true } },
        members: {
          orderBy: [{ createdAt: "asc" }, { botId: "asc" }],
          select: { botId: true, bot: { select: { name: true, archivedAt: true } } },
        },
      },
      orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }, { id: "asc" }],
      take: GROUP_PAGE_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    for (const group of page) {
      const members = group.members
        .filter((member) => member.bot.archivedAt === null)
        .map((member) => ({ id: member.botId, name: singleLine(member.bot.name) }));
      if (members.length < GROUP_MEMBER_MIN) continue;
      visible.push({
        id: group.id,
        name: singleLine(group.name),
        members,
        section: group.section ? singleLine(group.section.name) : null,
        pinned: group.pinned,
      });
      if (visible.length > FLEET_GROUP_LIMIT) return visible;
    }
    if (page.length < GROUP_PAGE_SIZE) return visible;
    cursor = page.at(-1)!.id;
  }
}

/** Move a bot or group into a section, clear its section, or pin it. Any of the user's. */
export async function organizeBot(
  deps: FleetDeps & { runSecrets: readonly string[] },
  run: FleetRun,
  args: Record<string, unknown>,
): Promise<{ ok: true } | { error: string }> {
  const bot = text(args.bot_id) ?? text(args.bot_name);
  const group = text(args.group_id) ?? text(args.group_name);
  if (bot && group) return { error: "Pass a bot or a group, not both." };
  if (!bot && !group) return { error: "Pass bot_id, bot_name, group_id or group_name." };
  for (const flag of ["pinned", "clear_section"] as const) {
    const value = args[flag];
    if (value !== undefined && value !== null && typeof value !== "boolean") {
      return { error: `${flag} must be true or false.` };
    }
  }
  const pinned = typeof args.pinned === "boolean" ? args.pinned : undefined;
  // Clearing is explicit: a null or blank section is an omitted field, never a request to clear.
  const clearSection = args.clear_section === true;
  let section: string | null | undefined;
  if (typeof args.section === "string" && args.section.trim()) {
    const parsed = BotSectionName.safeParse(singleLine(args.section));
    if (!parsed.success) return { error: `section: ${issueMessage(parsed.error)}` };
    const credential = credentialField({ section: parsed.data }, deps.runSecrets);
    if (credential) return { error: credential };
    section = parsed.data;
  } else if (args.section !== undefined && args.section !== null && args.section !== "") {
    return { error: "section must be a section name." };
  }
  if (clearSection && section) return { error: "Pass section or clear_section, not both." };
  if (clearSection) section = null;
  if (section === undefined && pinned === undefined) {
    return { error: "Pass section, clear_section or pinned." };
  }

  const actor = actorOf(run);
  try {
    if (bot) {
      const target = await resolveBot(deps.prisma, run, args);
      if ("error" in target) return { error: target.error };
      if (!target.thread) return { error: NOT_FOUND };
      const guard = botAudienceGuard(run, target.id);
      // A named section is always the user's own: found or created by name in their scope.
      if (section) {
        await createRepos(deps.prisma).createBotSection(actor, {
          botId: target.id,
          name: section,
          guard,
        });
      }
      await commitBotUpdate({
        prisma: deps.prisma,
        notify: (threadId, seq) => deps.events.notify(threadId, seq),
        spaceId: run.spaceId,
        threadId: target.thread.id,
        botId: target.id,
        emitBotUpdated: true,
        guard,
        data: {
          ...(pinned !== undefined ? { pinned } : {}),
          ...(section === null ? { sectionId: null } : {}),
        },
      });
      return { ok: true };
    }
    const target = await resolveGroup(deps.prisma, run, args);
    if ("error" in target) return { error: target.error };
    if (
      target.members.filter((member) => member.bot.archivedAt === null).length < GROUP_MEMBER_MIN
    ) {
      return { error: NOT_FOUND };
    }
    const guard = groupAudienceGuard(
      run,
      target.members.map((member) => member.botId),
    );
    if (section) {
      await createRepos(deps.prisma).createBotSection(actor, {
        groupId: target.id,
        name: section,
        guard,
      });
    }
    const updated = await createGroupRepos(deps.prisma).updateGroup(actor, {
      groupId: target.id,
      pinned,
      ...(section === null ? { sectionId: null } : {}),
      guard,
    });
    await appendGroupEvent(deps, run, "group.updated", updated.group);
    return { ok: true };
  } catch (error) {
    return repoRefusal(error);
  }
}

const GROUP_AUDIENCE_CHANGED =
  "The group's sharing changed while this change waited for approval. Ask again.";

const CHILD_AUDIENCE_CHANGED =
  "That bot's sharing changed while this change waited for approval. Ask again.";

/** Recheck the approved members against the current chat while the group and bots are locked. */
function groupAudienceGuard(run: FleetRun, botIds: string[]) {
  return async (tx: Prisma.TransactionClient) => {
    const speakers = await chatSpeakers(tx, run.botId, run.threadId);
    const audience = [...new Set([...speakers, ...botIds])].sort();
    for (const botId of audience)
      await tx.$queryRaw`SELECT id FROM "bots" WHERE id = ${botId} FOR NO KEY UPDATE`;
    if (!(await sameAudience(tx, audience, audience[0]!)))
      throw new IsolationError(GROUP_AUDIENCE_CHANGED);
  };
}

/** Recheck the child against the current chat while the child and speakers are locked. */
function botAudienceGuard(run: FleetRun, targetBotId: string) {
  return async (tx: Prisma.TransactionClient) => {
    const speakers = await chatSpeakers(tx, run.botId, run.threadId);
    const audience = [...new Set([...speakers, targetBotId])].sort();
    for (const botId of audience)
      await tx.$queryRaw`SELECT id FROM "bots" WHERE id = ${botId} FOR NO KEY UPDATE`;
    const currentSpeakers = await chatSpeakers(tx, run.botId, run.threadId);
    const currentAudience = [...new Set([...currentSpeakers, targetBotId])].sort();
    for (const botId of currentAudience)
      await tx.$queryRaw`SELECT id FROM "bots" WHERE id = ${botId} FOR NO KEY UPDATE`;
    if (!(await sameAudience(tx, currentAudience, targetBotId)))
      throw new IsolationError(CHILD_AUDIENCE_CHANGED);
  };
}

/** Create the approved group, or return the active one with the same name and members. */
export async function createFleetGroup(
  deps: FleetDeps,
  run: FleetRun,
  canonical: Record<string, unknown>,
): Promise<
  { groupId: string; threadId: string; name: string; members: Member[] } | { error: string }
> {
  const parsed = CreateGroupInput.safeParse({ name: canonical.name, botIds: canonical.botIds });
  if (!parsed.success) return { error: issueMessage(parsed.error) };
  const { name, botIds } = parsed.data;
  const wanted = new Set(botIds);
  const sameName = await deps.prisma.chatGroup.findMany({
    where: { spaceId: run.spaceId, archivedAt: null, name },
    select: {
      id: true,
      name: true,
      thread: { select: { id: true } },
      members: {
        where: { bot: { archivedAt: null } },
        orderBy: [{ createdAt: "asc" }, { botId: "asc" }],
        select: { botId: true, bot: { select: { name: true } } },
      },
    },
  });
  const existing = sameName.find(
    (group) =>
      group.thread &&
      group.members.length === wanted.size &&
      group.members.every((member) => wanted.has(member.botId)),
  );
  if (existing?.thread) {
    try {
      await deps.prisma.$transaction(async (tx) => {
        await lockSpaceGroup(tx, run, existing.id);
        const current = await tx.chatGroup.findFirst({
          where: { id: existing.id, spaceId: run.spaceId, archivedAt: null },
          select: {
            members: {
              where: { bot: { archivedAt: null } },
              select: { botId: true },
            },
          },
        });
        if (
          !current ||
          current.members.length !== wanted.size ||
          !current.members.every((member) => wanted.has(member.botId))
        )
          throw new IsolationError("Group members changed. Refresh and try again.");
        await groupAudienceGuard(run, botIds)(tx);
      });
    } catch (error) {
      return repoRefusal(error);
    }
    return {
      groupId: existing.id,
      threadId: existing.thread.id,
      name: singleLine(existing.name),
      members: existing.members.map((member) => ({
        id: member.botId,
        name: singleLine(member.bot.name),
      })),
    };
  }
  let group: Group;
  try {
    group = await createGroupRepos(deps.prisma).createGroup(actorOf(run), {
      name,
      botIds,
      sourceThreadId: run.threadId,
      guard: groupAudienceGuard(run, botIds),
    });
  } catch (error) {
    return repoRefusal(error);
  }
  await appendGroupEvent(deps, run, "group.created", { ...group, threadId: run.threadId });
  return {
    groupId: group.id,
    threadId: group.threadId,
    name: singleLine(group.name),
    members: group.members.map((member) => ({ id: member.botId, name: singleLine(member.name) })),
  };
}

/** Apply the approved membership change against the members the card was built from. */
export async function updateFleetGroup(
  deps: FleetDeps & Parameters<typeof stopCancelledGroupRuns>[0],
  run: FleetRun,
  canonical: Record<string, unknown>,
): Promise<
  | { ok: true; group: { id: string; name: string; threadId: string; members: Member[] } }
  | { error: string }
> {
  const parsed = UpdateGroupInput.safeParse({
    groupId: canonical.groupId,
    name: canonical.name,
    botIds: canonical.botIds,
    expectedBotIds: canonical.expectedBotIds,
  });
  if (!parsed.success) return { error: issueMessage(parsed.error) };
  let updated: Awaited<ReturnType<ReturnType<typeof createGroupRepos>["updateGroup"]>>;
  try {
    updated = await createGroupRepos(deps.prisma).updateGroup(actorOf(run), {
      ...parsed.data,
      ...(parsed.data.botIds
        ? {
            sourceThreadId: run.threadId,
            guard: groupAudienceGuard(run, parsed.data.botIds),
          }
        : {}),
    });
  } catch (error) {
    return repoRefusal(error);
  }
  await appendGroupEvent(deps, run, "group.updated", updated.group);
  // The change is committed: a failed cleanup must not leave the approved effect uncertain.
  await stopCancelledGroupRuns(deps, run, updated).catch((error) =>
    getLogger().error("group member teardown", error),
  );
  const { group } = updated;
  return {
    ok: true,
    group: {
      id: group.id,
      name: singleLine(group.name),
      threadId: group.threadId,
      members: group.members.map((member) => ({ id: member.botId, name: singleLine(member.name) })),
    },
  };
}

export const CHILD_CHANGED = "child changed; read it again with list_fleet";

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
      data: { instructions },
      expectedInstructions: current.instructions,
      reason: `Updated by ${singleLine(caller?.name ?? "a bot")}`,
      instructionsAuthorBotId: run.botId,
      guard: botAudienceGuard(run, child.id),
    });
  } catch (error) {
    if (error instanceof IsolationError) return { error: error.message };
    if (error instanceof InstructionConflictError) return { error: CHILD_CHANGED };
    throw error;
  }
  return { ok: true, botId: child.id, name: singleLine(child.name), length: instructions.length };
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
  const previous = asRecord(canonical.previous);
  if (
    (previous?.provider ?? null) !== child.modelProvider ||
    (previous?.model ?? null) !== child.modelId ||
    (previous?.thinkingLevel ?? null) !== (child.thinkingLevel ?? null)
  ) {
    return { error: "That bot's model changed since you approved; ask again." };
  }
  const validated = await validateBotModelChange(
    { prisma: deps.prisma, ...deps.modelChange },
    {
      userId: run.userId,
      spaceId: run.spaceId,
      provider: text(canonical.provider) ?? null,
      model: text(canonical.model) ?? null,
      thinkingLevel: text(canonical.thinkingLevel) ?? null,
      current: { provider: child.modelProvider, model: child.modelId },
    },
  );
  if (!validated.ok) return { error: validated.error };
  try {
    await commitBotUpdate({
      prisma: deps.prisma,
      notify: (threadId, seq) => deps.events.notify(threadId, seq),
      spaceId: run.spaceId,
      threadId: child.thread.id,
      botId: child.id,
      emitBotUpdated: true,
      expectedSettings: {
        modelProvider: child.modelProvider,
        modelId: child.modelId,
        thinkingLevel: child.thinkingLevel ?? null,
      },
      data: {
        modelProvider: validated.provider,
        modelId: validated.model,
        thinkingLevel: validated.thinkingLevel,
      },
      guard: botAudienceGuard(run, child.id),
    });
  } catch (error) {
    if (error instanceof IsolationError) return { error: error.message };
    if (isRecordNotFound(error))
      return { error: "That bot's model changed since you approved; ask again." };
    throw error;
  }
  return {
    ok: true,
    botId: child.id,
    name: singleLine(child.name),
    provider: validated.provider,
    model: validated.model,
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
  // The approved app, as the bot is linked now: a routine for an app it was linked to before
  // is not the approved one.
  const linked =
    typeof on?.chat === "string"
      ? await deps.prisma.messagingIdentity.findUnique({
          where: { botId: child.id },
          select: { provider: true },
        })
      : null;
  // A chat app the bot no longer links matches nothing (""), and creation then refuses it.
  const chatProvider =
    typeof on?.chat === "string"
      ? ((linked && messagingProviderNamed(on.chat, [linked.provider])) ?? "")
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
      createdByBotId: run.botId,
      timezone: replayTimezone,
      crons: { equals: cron ? [cron] : [] },
      active: true,
      ...(runAt ? { nextRunAt: new Date(runAt) } : {}),
      endsAt: endAt ? routineEndInZone(new Date(endAt), timezone, replayTimezone) : null,
      // The identical routine has the approved events too, so a retry returns it instead of a
      // twin. A bot links one chat app, so any chat event on it is the approved one.
      webhookEnabled: on?.webhook === true,
      githubEnabled: on?.git === true,
      messageProvider: chatProvider,
      emailSenders: typeof on?.email === "string" ? on.email : null,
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
  try {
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
      createdByBotId: run.botId,
      guard: botAudienceGuard(run, child.id),
    });
    return "error" in created ? created : { ...created, ...target };
  } catch (error) {
    if (error instanceof IsolationError) return { error: error.message };
    throw error;
  }
}

export function actorOf(run: FleetRun): Actor {
  return { spaceId: run.spaceId, userId: run.userId, email: "", isDeploymentOwner: false };
}

const DEFAULT_ISOLATION_MESSAGE = new IsolationError().message;

/** A bare isolation failure says only "not found"; one with its own message says why. */
function repoRefusal(error: unknown): { error: string } {
  if (error instanceof IsolationError) {
    return { error: error.message === DEFAULT_ISOLATION_MESSAGE ? NOT_FOUND : error.message };
  }
  if (error instanceof SpaceDeletionInProgressError) return { error: error.message };
  throw error;
}

/** The change is committed; a lost sidebar refresh must not turn it into a failure. */
async function appendGroupEvent(
  deps: FleetDeps,
  run: FleetRun,
  type: "group.created" | "group.updated",
  group: { id: string; name: string; threadId: string },
) {
  try {
    await deps.events.append({
      spaceId: run.spaceId,
      threadId: group.threadId,
      botId: run.botId,
      // A run belongs to one thread; an event in another thread carries no run.
      ...(group.threadId === run.threadId ? { runId: run.runId } : {}),
      type,
      payload: { groupId: group.id, name: singleLine(group.name) },
    });
  } catch (error) {
    getLogger().error(`${type} notification`, error);
  }
}

const botSelect = {
  id: true,
  name: true,
  modelProvider: true,
  modelId: true,
  thinkingLevel: true,
  userId: true,
  thread: { select: { id: true } },
} satisfies Prisma.BotSelect;

/** Bots shared with exactly the people who see every bot speaking in this run's chat. */
async function speakerAudienceWhere(
  prisma: PrismaClient,
  run: FleetRun,
): Promise<Prisma.BotWhereInput> {
  const speakers = await chatSpeakers(prisma, run.botId, run.threadId);
  return { AND: await Promise.all(speakers.map((id) => sameAudienceWhere(prisma, id))) };
}

/** Groups the caller can see whose every bot is shared with the same people as the chat. */
async function reachableGroupsWhere(
  prisma: PrismaClient,
  run: FleetRun,
): Promise<Prisma.ChatGroupWhereInput> {
  const covered = await speakerAudienceWhere(prisma, run);
  return { AND: [groupVisibleWhere(run.userId), { members: { every: { bot: covered } } }] };
}

/** Bots the caller may manage that are shared with the same people as the chat. */
async function activeBotsWhere(prisma: PrismaClient, run: FleetRun): Promise<Prisma.BotWhereInput> {
  const covered = await speakerAudienceWhere(prisma, run);
  return { ...managedBotsWhere(run), archivedAt: null, AND: [covered] };
}

/** Exact ids or exact names, in the order given; every one must match exactly one active bot. */
export async function resolveBots(
  prisma: PrismaClient,
  run: FleetRun,
  input: { ids?: string[]; names?: string[] },
): Promise<Member[] | Refusal> {
  const ids = input.ids ?? [];
  const names = input.names ?? [];
  const rows = await prisma.bot.findMany({
    where: {
      ...(await activeBotsWhere(prisma, run)),
      ...(ids.length ? { id: { in: ids } } : { name: { in: names } }),
    },
    select: { id: true, name: true },
  });
  const members: Member[] = [];
  for (const id of ids) {
    const row = rows.find((candidate) => candidate.id === id);
    if (!row) return refuse(`No bot with id "${id}". Call list_fleet for ids.`);
    members.push({ id: row.id, name: row.name });
  }
  for (const name of names) {
    const matching = rows.filter((candidate) => candidate.name === name);
    if (matching.length === 0) {
      return refuse(`No bot named "${name}". Call list_fleet and pass bot_id.`);
    }
    if (matching.length > 1) {
      return refuse(`More than one bot is named "${name}". Pass bot_id instead.`);
    }
    members.push({ id: matching[0]!.id, name: matching[0]!.name });
  }
  return members;
}

/** One active bot in the current user’s space, by `bot_id` or exact `bot_name`. */
export async function resolveBot(
  prisma: PrismaClient,
  run: FleetRun,
  args: Record<string, unknown>,
) {
  const id = text(args.bot_id);
  const name = text(args.bot_name);
  if (id && name) return refuse("Pass bot_id or bot_name, not both.");
  if (!id && !name) return refuse("Pass bot_id or bot_name.");
  const target = id ? { id } : { name };
  const bots = await prisma.bot.findMany({
    where: { ...(await activeBotsWhere(prisma, run)), ...target },
    select: botSelect,
    take: 2,
  });
  if (bots.length > 1) {
    return refuse(`More than one bot is named "${name}". Pass bot_id instead.`);
  }
  if (bots[0]) return bots[0];
  return refuse(
    id
      ? `No bot with id "${id}". Call list_fleet for ids.`
      : `No bot named "${name}". Call list_fleet and pass bot_id.`,
  );
}

/** One active group of the space, by `group_id` or exact `group_name`. Groups have no creator. */
export async function resolveGroup(
  prisma: PrismaClient,
  run: FleetRun,
  args: Record<string, unknown>,
) {
  const id = text(args.group_id);
  const name = text(args.group_name);
  if (id && name) return refuse("Pass group_id or group_name, not both.");
  if (!id && !name) return refuse("Pass group_id or group_name.");
  const groups = await prisma.chatGroup.findMany({
    where: {
      spaceId: run.spaceId,
      archivedAt: null,
      ...(await reachableGroupsWhere(prisma, run)),
      ...(id ? { id } : { name }),
    },
    select: {
      id: true,
      name: true,
      members: {
        orderBy: { createdAt: "asc" },
        select: { botId: true, bot: { select: { name: true, archivedAt: true } } },
      },
    },
    take: 2,
  });
  if (groups.length > 1) {
    return refuse(`More than one group is named "${name}". Pass group_id instead.`);
  }
  if (groups[0]) return groups[0];
  return refuse(
    id
      ? `No group with id "${id}". Call list_fleet for ids.`
      : `No group named "${name}". Call list_fleet and pass group_id.`,
  );
}

export function refuse(error: string): Refusal {
  return { ok: false, error };
}

/** Providers send omitted optional fields as null or blank; treat those as absent. */
export function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** Absent means empty; anything other than a list of non-empty strings is refused. */
export function stringList(value: unknown, field: string): string[] | Refusal {
  if (value === undefined || value === null) return [];
  const items = Array.isArray(value) ? value.map(text) : undefined;
  if (!items || items.some((item) => item === undefined)) {
    return refuse(`${field} must be a list of non-empty strings.`);
  }
  return items as string[];
}

/** Names reach the card as one line, so a name cannot add lines of its own. */
