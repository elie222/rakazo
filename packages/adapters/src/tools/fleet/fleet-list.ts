import { canonicalPiProviderId, GROUP_MEMBER_MIN } from "@rakazo/contracts";
import { keysetPage, keysetTake } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { botChatMutedFor } from "@rakazo/db";
import { createdByWhere } from "../../bots/child-bots.js";
import { listPiCatalog, scriptedCatalogEntry } from "../../runtime/pi/models/pi-models.js";
import type { FleetPrepareDeps, FleetRun } from "../fleet-tools.js";
import { resolveBot, visibleActiveBotsWhere } from "./fleet-access.js";
import { singleLine, text } from "./fleet-fields.js";
import type { Member } from "./fleet-groups.js";

const FLEET_BOT_LIMIT = 200;
const FLEET_GROUP_LIMIT = 100;
const FLEET_SECTION_LIMIT = 100;
const FLEET_ROSTER_MAX_LENGTH = 60_000;
const GROUP_PAGE_SIZE = 200;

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
  /** With `bot_id`: its settings, and what an instruction edit must start from. */
  bot?: Omit<FleetBot, "section" | "pinned" | "createdByMe"> & {
    notifyOnFinish: boolean;
    dailyCheckIns: boolean;
    readAloud: boolean;
    replyMode: string;
    instructions: string;
    instructionsVersion: string;
  };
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
      select: {
        description: true,
        modelProvider: true,
        modelId: true,
        thinkingLevel: true,
        notifyOnFinish: true,
        dailyCheckIns: true,
        autoSpeak: true,
        replyMode: true,
        instructions: true,
        instructionHistory: true,
      },
    });
    const model =
      row.modelProvider && row.modelId
        ? modelLabel(row.modelProvider, row.modelId)
        : botModelLabel(row, await deps.modelChange.defaultModel());
    detail = {
      id: child.id,
      name: singleLine(child.name),
      description: row.description,
      model,
      thinkingLevel: row.thinkingLevel ?? "default",
      notifyOnFinish: !(await botChatMutedFor(
        prisma,
        { botId: child.id, userId: run.userId },
        row,
      )),
      dailyCheckIns: row.dailyCheckIns,
      readAloud: row.autoSpeak,
      replyMode: row.replyMode,
      instructionsVersion: instructionsVersionOf(row),
      instructions: row.instructions,
    };
  }
  if (detail) return { bot: detail, bots: [], groups: [], sections: [], truncated: false };
  const [bots, groups, sections, fallback] = await Promise.all([
    prisma.bot.findMany({
      where: await visibleActiveBotsWhere(prisma, run),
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
      take: keysetTake(FLEET_BOT_LIMIT),
    }),
    visibleGroups(prisma, run),
    prisma.botSection.findMany({
      where: { spaceId: run.spaceId },
      select: { name: true },
      orderBy: { position: "asc" },
      take: keysetTake(FLEET_SECTION_LIMIT),
    }),
    deps.modelChange.defaultModel(),
  ]);
  const { items: listedBots, hasMore: moreBots } = keysetPage(bots, FLEET_BOT_LIMIT);
  const { items: listedGroups, hasMore: moreGroups } = keysetPage(groups, FLEET_GROUP_LIMIT);
  const { items: listedSections, hasMore: moreSections } = keysetPage(
    sections,
    FLEET_SECTION_LIMIT,
  );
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
    groups: listedGroups,
    sections: listedSections.map((section) => singleLine(section.name)),
    truncated: moreBots || moreGroups || moreSections,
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
  for (;;) {
    const page = await prisma.chatGroup.findMany({
      where: { spaceId: run.spaceId, archivedAt: null },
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

/** A bot's model as its own settings read shows it: the space default is marked "(default)". */
export function botModelLabel(
  bot: { modelProvider: string | null; modelId: string | null },
  fallback: { provider: string | null; model: string | null },
): string {
  if (bot.modelProvider && bot.modelId) return modelLabel(bot.modelProvider, bot.modelId);
  return `${modelLabel(fallback.provider, fallback.model)} (default)`;
}

export function modelLabel(provider: string | null, model: string | null): string {
  if (!provider || !model) return "Default model";
  const catalog = [...listPiCatalog(), scriptedCatalogEntry];
  const catalogProvider = canonicalPiProviderId(provider);
  const entry = catalog.find((item) => item.provider === catalogProvider && item.id === model);
  const providerName =
    catalog.find((item) => item.provider === catalogProvider)?.providerName ?? provider;
  return entry ? `${entry.providerName}: ${entry.label}` : `${model} (${providerName})`;
}
