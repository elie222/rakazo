import type { Group } from "@rakazo/contracts";
import {
  BotSectionName,
  CreateGroupInput,
  GROUP_MEMBER_MAX,
  GROUP_MEMBER_MIN,
  UpdateGroupInput,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  assertCanChangeBot,
  commitBotUpdate,
  createGroupRepos,
  createRepos,
  IsolationError,
  SpaceDeletionInProgressError,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { stopCancelledGroupRuns } from "../../computers/computer-idle.js";
import type { FleetDeps, FleetPrepareDeps, FleetPrepared, FleetRun } from "../fleet-tools.js";
import { actorOf, NOT_FOUND, resolveBot, visibleActiveBotsWhere } from "./fleet-access.js";
import type { Refusal } from "./fleet-fields.js";
import {
  cardName,
  credentialField,
  issueMessage,
  refuse,
  singleLine,
  text,
} from "./fleet-fields.js";

export type Member = { id: string; name: string };

const GROUP_SIZE_ERROR = `A group needs ${GROUP_MEMBER_MIN} to ${GROUP_MEMBER_MAX} bots.`;

export async function prepareCreateGroup(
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

export async function prepareUpdateGroup(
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
      await assertCanChangeBot(deps.prisma, actor, target);
      // A named section is always the user's own: found or created by name in their scope.
      if (section) {
        await createRepos(deps.prisma).createBotSection(actor, { botId: target.id, name: section });
      }
      await commitBotUpdate({
        prisma: deps.prisma,
        notify: (threadId, seq) => deps.events.notify(threadId, seq),
        actor,
        spaceId: run.spaceId,
        threadId: target.thread.id,
        botId: target.id,
        emitBotUpdated: true,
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
    if (section) {
      await createRepos(deps.prisma).createBotSection(actor, { groupId: target.id, name: section });
    }
    const updated = await createGroupRepos(deps.prisma).updateGroup(actor, {
      groupId: target.id,
      pinned,
      ...(section === null ? { sectionId: null } : {}),
    });
    await appendGroupEvent(deps, run, "group.updated", updated.group);
    return { ok: true };
  } catch (error) {
    return repoRefusal(error);
  }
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
    group = await createGroupRepos(deps.prisma).createGroup(actorOf(run), { name, botIds });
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
    updated = await createGroupRepos(deps.prisma).updateGroup(actorOf(run), parsed.data);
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

const DEFAULT_ISOLATION_MESSAGE = new IsolationError().message;

/** A bare isolation failure says only "not found"; one with its own message says why. */
export function repoRefusal(error: unknown): { error: string } {
  if (error instanceof IsolationError) {
    return { error: error.message === DEFAULT_ISOLATION_MESSAGE ? NOT_FOUND : error.message };
  }
  if (error instanceof SpaceDeletionInProgressError || error instanceof ClientError) {
    return { error: error.message };
  }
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

/** Exact ids or exact names, in the order given; every one must match exactly one active bot. */
async function resolveBots(
  prisma: PrismaClient,
  run: FleetRun,
  input: { ids?: string[]; names?: string[] },
): Promise<Member[] | Refusal> {
  const ids = input.ids ?? [];
  const names = input.names ?? [];
  const rows = await prisma.bot.findMany({
    where: {
      ...(await visibleActiveBotsWhere(prisma, run)),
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

/** One active group of the space, by `group_id` or exact `group_name`. Groups have no creator. */
async function resolveGroup(prisma: PrismaClient, run: FleetRun, args: Record<string, unknown>) {
  const id = text(args.group_id);
  const name = text(args.group_name);
  if (id && name) return refuse("Pass group_id or group_name, not both.");
  if (!id && !name) return refuse("Pass group_id or group_name.");
  const groups = await prisma.chatGroup.findMany({
    where: {
      spaceId: run.spaceId,
      archivedAt: null,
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

/** Absent means empty; anything other than a list of non-empty strings is refused. */
function stringList(value: unknown, field: string): string[] | Refusal {
  if (value === undefined || value === null) return [];
  const items = Array.isArray(value) ? value.map(text) : undefined;
  if (!items || items.some((item) => item === undefined)) {
    return refuse(`${field} must be a list of non-empty strings.`);
  }
  return items as string[];
}

function memberNames(members: Member[]): string {
  return members.map((member) => singleLine(member.name)).join(", ");
}
