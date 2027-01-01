import { wakeRun } from "@rakazo/adapters";
import type { Actor, Bot } from "@rakazo/contracts";
import { FIRST_BOT_SPAWN_KEY } from "@rakazo/contracts";
import { displayName } from "@rakazo/core";
import { lockRows, THREAD_LOCK_TRANSACTION_OPTIONS } from "@rakazo/db";
import type { RouterDeps } from "../router.js";
import { modelSetup } from "../routes/shared.js";
import { botIntroPrompt } from "./hidden-turns.prompt.js";

/** Fixed provider labels safe to mention in the first-bot intro prompt (never mutable display names). */
const INTRO_PROVIDER_LABELS: Record<string, string> = {
  gmail: "Gmail",
  googlecalendar: "Google Calendar",
  googledrive: "Google Drive",
  github: "GitHub",
  notion: "Notion",
  slack: "Slack",
  googlesheets: "Google Sheets",
  googledocs: "Google Docs",
  linear: "Linear",
  figma: "Figma",
  outlook: "Outlook",
};

/**
 * Creating a bot asks only for a name and a look, so one hidden-prompt turn greets the user and
 * asks what the bot is for. The executor limits the "created" trigger to that question and the
 * bot's own profile, and answering resumes the run as the user's turn.
 */
export async function enqueueBotIntroRun(deps: RouterDeps, actor: Actor, bot: Bot): Promise<void> {
  const threadId = bot.threadId;
  if (!threadId) return;
  // In the scripted test/eval runtime an automatic run would compete with the harness's next
  // queued response.
  if (deps.env.agentRuntime === "scripted") return;
  if ((await modelSetup(deps, actor)).needsModel) return;
  const isFirstBot = bot.spawnKey === FIRST_BOT_SPAWN_KEY;
  const [user, space] = await Promise.all([
    deps.prisma.user.findUnique({ where: { id: actor.userId }, select: { name: true } }),
    deps.prisma.space.findUnique({
      where: { id: actor.spaceId },
      select: { name: true, isDefault: true, createdByUserId: true },
    }),
  ]);
  // Only pass account-level signup survey and connected app context in the user's own personal
  // default Space, never in a shared team Space where teammates can read the thread.
  const personalFirstBot = Boolean(
    isFirstBot && space?.isDefault && space.createdByUserId === actor.userId,
  );
  const [signupSurvey, connectedRows] = personalFirstBot
    ? await Promise.all([
        deps.prisma.signupSurvey.findUnique({
          where: { userId: actor.userId },
          select: { use: true, teamSize: true, reason: true },
        }),
        deps.prisma.connection?.findMany
          ? deps.prisma.connection.findMany({
              // Only personal connections created by this user (never org-shared connections or
              // mutable labels editable by another org admin).
              where: {
                spaceId: actor.spaceId,
                userId: actor.userId,
                organizationId: null,
                status: "connected",
              },
              select: { provider: true },
              orderBy: { createdAt: "asc" },
              take: 8,
            })
          : Promise.resolve([]),
      ])
    : [null, []];
  const connectedApps = Array.from(
    new Set(
      connectedRows
        .map((row) => INTRO_PROVIDER_LABELS[row.provider.toLowerCase()])
        .filter((label): label is string => Boolean(label)),
    ),
  );
  const prompt = botIntroPrompt({
    userName: displayName(user?.name, ""),
    spaceName: space && !space.isDefault ? space.name.trim() || null : null,
    disabledBuiltinTools: bot.disabledBuiltinTools ?? [],
    signupSurvey,
    ...(connectedApps.length ? { connectedApps } : {}),
  });
  const run = await deps.prisma.$transaction(async (tx) => {
    // An idempotent create (spawnKey) returns the bot it already made; it gets one intro.
    await lockRows(tx, { threads: threadId });
    if (await tx.run.findFirst({ where: { botId: bot.id }, select: { id: true } })) return null;
    return tx.run.create({
      data: {
        spaceId: actor.spaceId,
        botId: bot.id,
        threadId,
        prompt,
        userId: actor.userId,
        status: "queued",
        trigger: "created",
      },
      select: { id: true },
    });
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (run) await wakeRun(deps.jobs, run.id);
}
