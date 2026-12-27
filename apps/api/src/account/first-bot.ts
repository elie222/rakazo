import { createHash } from "node:crypto";
import type { Actor, Bot } from "@rakazo/contracts";
import { BOT_COLOR_LIST, FIRST_BOT_SPAWN_KEY } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { BotCreationLockedError, personalOrganizationSlug, runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";

// A deletion keeps the bot id even after a rename, so a later login cannot resurrect it.
function rakazoId(actor: Actor) {
  return createHash("sha256")
    .update(JSON.stringify(["rakazo", actor.spaceId, actor.userId]))
    .digest("hex")
    .slice(0, 32);
}

function rakazoInput(actor: Actor) {
  return {
    id: rakazoId(actor),
    name: "Rakazo",
    description: "",
    instructions: "",
    notifyOnFinish: true,
    dailyCheckIns: false,
    computerMode: "dedicated",
    conversationMode: "private",
    color: BOT_COLOR_LIST.find((color) => color.id === "orange")!.hex,
    spawnKey: FIRST_BOT_SPAWN_KEY,
  } as const;
}

async function personalSpace(prisma: PrismaClient, actor: Actor) {
  return prisma.space.findFirst({
    where: {
      id: actor.spaceId,
      isDefault: true,
      createdByUserId: actor.userId,
      organization: { slug: personalOrganizationSlug(actor.userId) },
      pausedAt: null,
      deletingAt: null,
      memberships: { some: { userId: actor.userId } },
    },
    select: { id: true },
  });
}

/** Existing accounts keep their bots, including legacy Chiefs, without an onboarding greeting. */
export async function addMissingRakazo(
  deps: Pick<FirstBotDeps, "prisma" | "createBot">,
  actor: Actor,
  visibleSpaceIds: string[] = [],
) {
  if (!(await personalSpace(deps.prisma, actor))) return;
  const id = rakazoId(actor);
  if (
    await deps.prisma.bot.findFirst({
      where: { spaceId: actor.spaceId, OR: [{ id }, { spawnKey: FIRST_BOT_SPAWN_KEY }] },
      select: { id: true },
    })
  )
    return;
  // Legacy deletions have no spawn key, and a renamed first bot cannot be identified by name.
  // Respect any deletion in the personal space rather than recreating a removed assistant.
  if (
    await deps.prisma.botDeletion.findFirst({
      where: { spaceId: actor.spaceId },
      select: { id: true },
    })
  )
    return;
  // A populated guest Space also suppresses the client onboarding flow.
  if (await hasChatHistory(deps.prisma, actor, visibleSpaceIds))
    await deps.createBot(actor, rakazoInput(actor));
}

type BotCreate = ReturnType<typeof rakazoInput>;

export type FirstBotDeps = {
  prisma: PrismaClient;
  /** Idempotent on spawnKey: a concurrent create of the same key returns the bot that won. */
  createBot: (actor: Actor, input: BotCreate) => Promise<Bot>;
  /** Starts a new bot's intro run, which asks what it is for when a model is set up. */
  introduce: (actor: Actor, bot: Bot) => Promise<void>;
  /** Posts the focus choice while the thread is still idle and no intro run asks instead. */
  promptFocus: (actor: Actor, botId: string) => Promise<void>;
};

/** Welcome a new account once. Existing accounts get Rakazo through space navigation. */
export async function ensureFirstBot(
  deps: FirstBotDeps,
  actor: Actor,
): Promise<{ botId: string | null }> {
  const botId =
    (await existingFirstBot(deps.prisma, actor)) ??
    (await createFirstBot(deps, actor)) ??
    // Another tab or device may have made Rakazo between the two reads, so its history is Rakazo.
    (await existingFirstBot(deps.prisma, actor));
  return { botId };
}

async function existingFirstBot(prisma: PrismaClient, actor: Actor): Promise<string | null> {
  const candidates = await prisma.bot.findMany({
    where: {
      spaceId: actor.spaceId,
      archivedAt: null,
      OR: [{ spawnKey: FIRST_BOT_SPAWN_KEY }, { name: "Chief" }],
    },
    select: { id: true, spawnKey: true },
    orderBy: { createdAt: "asc" },
  });
  // A Chief made before the spawn key existed is matched by name.
  const found =
    candidates.find((bot) => bot.spawnKey === FIRST_BOT_SPAWN_KEY) ?? candidates.at(0) ?? null;
  return found?.id ?? null;
}

async function createFirstBot(deps: FirstBotDeps, actor: Actor): Promise<string | null> {
  if (await hasChatHistory(deps.prisma, actor)) return null;
  if (!(await personalSpace(deps.prisma, actor))) return null;
  let bot: Bot;
  try {
    bot = await deps.createBot(actor, rakazoInput(actor));
  } catch (error) {
    // The owner bars members from creating bots, so the invitee opens the Space as it is.
    if (error instanceof BotCreationLockedError) return null;
    throw error;
  }
  // Each runs at most once per thread, and in this order: the focus card waits for an intro run
  // that is already committed, so a concurrent call cannot leave both openers. A bot that is
  // only found is left as it is, since whoever created it greets it.
  await bestEffort("first bot intro run", deps.introduce(actor, bot));
  // A failed card leaves Rakazo usable; the person can type to it.
  await bestEffort("first bot focus prompt", deps.promptFocus(actor, bot.id));
  return bot.id;
}

/**
 * Whether the person has chatted before. Rakazo welcomes a new account, not a new Space: a chat in
 * any Space the person made means they have been here before, so a Space or organization they add
 * later starts empty. Navigation can additionally count visible memberships for backfill.
 * A request sees only its own Space, so this one read looks past it, and only at
 * whether the person's own Spaces hold anything: ids, never content.
 */
export function hasChatHistory(
  prisma: PrismaClient,
  actor: Actor,
  visibleSpaceIds: string[] = [],
): Promise<boolean> {
  return runAsSystem("first bot checks the person's own Spaces for chats", async () => {
    const created = await prisma.space.findMany({
      // Still a member: a Space handed over when they left an organization is no longer theirs to
      // look into, even as a yes or no.
      where: { createdByUserId: actor.userId, memberships: { some: { userId: actor.userId } } },
      select: { id: true },
    });
    const where = {
      spaceId: { in: [actor.spaceId, ...visibleSpaceIds, ...created.map((space) => space.id)] },
    };
    const select = { id: true } as const;
    const found = await Promise.all([
      prisma.bot.findFirst({ where, select }),
      prisma.chatGroup.findFirst({ where, select }),
      prisma.botDeletion.findFirst({ where, select }),
    ]);
    return found.some(Boolean);
  });
}
