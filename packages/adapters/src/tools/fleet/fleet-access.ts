import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { assertCanChangeBot, safeIsSpaceOwner, visibleBotWhere } from "@rakazo/db";
import { managedBotsWhere } from "../../bots/child-bots.js";
import { argumentGiven } from "../../bots/update-bot-patch.js";
import type { FleetRun } from "../fleet-tools.js";
import { refuse, text } from "./fleet-fields.js";

export const NOT_FOUND = "That bot or group is no longer available. Call list_fleet and try again.";

export function actorOf(run: FleetRun): Actor {
  return { spaceId: run.spaceId, userId: run.userId, email: "", isDeploymentOwner: false };
}

/** A tool call that only changes the caller's own mute of the bot, which every member may set. */
export function isMuteOnlyToolChange(args: Record<string, unknown>): boolean {
  if (!argumentGiven(args.notifyOnFinish) && !argumentGiven(args.notify_on_finish)) return false;
  return Object.entries(args).every(
    ([key, value]) =>
      key === "notifyOnFinish" ||
      key === "notify_on_finish" ||
      key === "bot_id" ||
      !argumentGiven(value),
  );
}

/** The private-bot manager rule as a tool refusal: only its creator or a Space owner changes it. */
export async function unmanagedBotRefusal(
  prisma: Pick<PrismaClient, "spaceMember">,
  run: FleetRun,
  bot: { userId: string; conversationMode?: string | null },
): Promise<{ error: string } | undefined> {
  try {
    await assertCanChangeBot(prisma, actorOf(run), bot);
  } catch (error) {
    if (error instanceof ClientError) return { error: error.message };
    throw error;
  }
  return undefined;
}

const botSelect = {
  id: true,
  name: true,
  modelProvider: true,
  modelId: true,
  thinkingLevel: true,
  userId: true,
  conversationMode: true,
  access: true,
  spaceRole: true,
  thread: { select: { id: true } },
} satisfies Prisma.BotSelect;

function activeBotsWhere(run: FleetRun): Prisma.BotWhereInput {
  return { ...managedBotsWhere(run), archivedAt: null };
}

export async function visibleActiveBotsWhere(
  prisma: PrismaClient,
  run: FleetRun,
): Promise<Prisma.BotWhereInput> {
  const spaceOwner = await safeIsSpaceOwner(prisma, actorOf(run));
  return { ...activeBotsWhere(run), AND: [visibleBotWhere(run.userId, spaceOwner)] };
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
    where: { ...(await visibleActiveBotsWhere(prisma, run)), ...target },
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
