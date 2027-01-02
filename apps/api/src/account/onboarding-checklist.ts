import type { Actor, OnboardingChecklist, OnboardingChecklistStepId } from "@rakazo/contracts";
import {
  ONBOARDING_CHECKLIST_REWARD_CENTS,
  ONBOARDING_CHECKLIST_STEP_IDS,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  connectionIn,
  grantOnboardingReward,
  isOnboardingRewardBillingEligible,
  mcpServerIn,
  onboardingRewardSource,
  personalOrOrganizationItemIn,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";

const ONBOARDING_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** PR #8340 launch time: only accounts created after launch are eligible so rewards do not pay retroactively. */
const ONBOARDING_CHECKLIST_LAUNCH_AT = new Date("2026-12-09T12:37:00.000Z");

type OnboardingChecklistDeps = {
  prisma: PrismaClient;
  billingEnabled: boolean;
  analytics?: RouterDeps["analytics"];
};

export async function getOnboardingChecklist(
  deps: OnboardingChecklistDeps,
  actor: Actor,
  now = new Date(),
): Promise<OnboardingChecklist> {
  const [user, space] = await Promise.all([
    deps.prisma.user.findUnique({
      where: { id: actor.userId },
      select: { createdAt: true, signupSurface: true },
    }),
    deps.prisma.space.findUnique({
      where: { id: actor.spaceId },
      select: {
        isDefault: true,
        createdByUserId: true,
        organizationId: true,
        organization: {
          select: { billing: { select: { status: true, cancelAtPeriodEnd: true } } },
        },
      },
    }),
  ]);

  // Only show and reward the checklist in the user's own default Space for accounts created
  // after launch, so invited teammates and pre-launch users cannot claim retroactive rewards.
  const eligible = Boolean(
    user &&
      space?.isDefault &&
      space.createdByUserId === actor.userId &&
      user.createdAt.getTime() >= ONBOARDING_CHECKLIST_LAUNCH_AT.getTime() &&
      now.getTime() - user.createdAt.getTime() <= ONBOARDING_WINDOW_MS,
  );
  if (!eligible) {
    return {
      eligible: false,
      creditsEnabled: false,
      totalRewardCents: 0,
      earnedRewardCents: 0,
      steps: [],
    };
  }

  const [
    firstMessage,
    firstUserRun,
    connectedConnection,
    connectedCapability,
    connectedMcpServer,
    connectedMessagingIdentity,
    connectedMessagingInstallation,
    routine,
    botCount,
    desktopDevice,
    desktopPush,
    mobileDevice,
    mobilePush,
  ] = await Promise.all([
    deps.prisma.message.findFirst({
      where: { role: "user", authorUserId: actor.userId, thread: { spaceId: actor.spaceId } },
      select: { id: true },
    }),
    // Answering the opener ask card promotes its run to trigger "user" without a user message row.
    deps.prisma.run.findFirst({
      where: { spaceId: actor.spaceId, userId: actor.userId, trigger: "user" },
      select: { id: true },
    }),
    deps.prisma.connection.findFirst({
      where: { ...connectionIn(actor), status: "connected" },
      select: { id: true },
    }),
    deps.prisma.capabilityInstall.findFirst({
      where: {
        ...personalOrOrganizationItemIn(actor),
        kind: { in: ["mcp", "api", "graphql", "connection"] },
      },
      select: { id: true },
    }),
    deps.prisma.mcpServer.findFirst({
      where: {
        ...mcpServerIn(actor),
        enabled: true,
        healthStatus: "ok",
      },
      select: { id: true },
    }),
    deps.prisma.messagingIdentity.findFirst({
      where: { spaceId: actor.spaceId, userId: actor.userId },
      select: { id: true },
    }),
    deps.prisma.messagingInstallation.findFirst({
      where: { spaceId: actor.spaceId, bot: { archivedAt: null } },
      select: { id: true },
    }),
    deps.prisma.routine.findFirst({
      where: { spaceId: actor.spaceId, userId: actor.userId },
      select: { id: true },
    }),
    deps.prisma.bot.count({
      where: { spaceId: actor.spaceId, userId: actor.userId },
    }),
    deps.prisma.userDevice?.findFirst
      ? deps.prisma.userDevice.findFirst({
          where: { userId: actor.userId, kind: "computer", revokedAt: null },
          select: { id: true },
        })
      : Promise.resolve(null),
    deps.prisma.desktopPushDevice?.findFirst
      ? deps.prisma.desktopPushDevice.findFirst({
          where: { userId: actor.userId },
          select: { userId: true },
        })
      : Promise.resolve(null),
    deps.prisma.userDevice?.findFirst
      ? deps.prisma.userDevice.findFirst({
          where: { userId: actor.userId, kind: "mobile", revokedAt: null },
          select: { id: true },
        })
      : Promise.resolve(null),
    deps.prisma.pushRegistration?.findFirst
      ? deps.prisma.pushRegistration.findFirst({
          where: { userId: actor.userId },
          select: { userId: true },
        })
      : Promise.resolve(null),
  ]);
  const hasDesktopApp = Boolean(desktopDevice || desktopPush);
  const hasMobileApp = Boolean(mobileDevice || mobilePush);
  const surface = user?.signupSurface ?? null;
  const gotApp =
    surface === "desktop"
      ? hasMobileApp
      : surface === "ios" || surface === "android"
        ? hasDesktopApp
        : hasDesktopApp || hasMobileApp;
  const connectedApp = Boolean(
    connectedConnection ||
      connectedCapability ||
      connectedMcpServer ||
      connectedMessagingIdentity ||
      connectedMessagingInstallation,
  );

  const organizationId = space?.organizationId ?? null;
  const creditsEnabled = Boolean(
    deps.billingEnabled &&
      organizationId &&
      isOnboardingRewardBillingEligible(space?.organization?.billing),
  );

  // Read all prior grants for this user in one query so already-earned milestones stay complete
  // even if the user later disconnects an app or archives a bot, and skip ledger locks on refresh.
  const allSources = ONBOARDING_CHECKLIST_STEP_IDS.map((stepId) =>
    onboardingRewardSource(actor.userId, stepId),
  );
  const existing = creditsEnabled
    ? await deps.prisma.billingEntry.findMany({
        where: { source: { in: allSources } },
        select: { source: true },
      })
    : [];
  const alreadyCredited = new Set(existing.map((entry) => entry.source));

  const completedMap: Record<OnboardingChecklistStepId, boolean> = {
    first_message:
      Boolean(firstMessage || firstUserRun) ||
      alreadyCredited.has(onboardingRewardSource(actor.userId, "first_message")),
    connect_app:
      Boolean(connectedApp) ||
      alreadyCredited.has(onboardingRewardSource(actor.userId, "connect_app")),
    create_routine:
      Boolean(routine) ||
      alreadyCredited.has(onboardingRewardSource(actor.userId, "create_routine")),
    second_bot:
      botCount >= 2 || alreadyCredited.has(onboardingRewardSource(actor.userId, "second_bot")),
    get_app: gotApp || alreadyCredited.has(onboardingRewardSource(actor.userId, "get_app")),
  };

  if (creditsEnabled && organizationId) {
    for (const stepId of ONBOARDING_CHECKLIST_STEP_IDS) {
      if (!completedMap[stepId]) continue;
      if (alreadyCredited.has(onboardingRewardSource(actor.userId, stepId))) continue;
      const rewardCents = ONBOARDING_CHECKLIST_REWARD_CENTS[stepId];
      const outcome = await bestEffort(
        "grant onboarding checklist reward",
        grantOnboardingReward(
          deps.prisma,
          { organizationId, userId: actor.userId, stepId, rewardCents },
          now,
        ),
      );
      if (outcome === "granted") {
        deps.analytics?.capture(actor.userId, {
          name: "onboarding_checklist_reward_granted",
          step: stepId,
          rewardCents,
        });
      }
    }
  }

  const steps = ONBOARDING_CHECKLIST_STEP_IDS.map((id) => ({
    id,
    completed: completedMap[id],
    rewardCents: creditsEnabled ? ONBOARDING_CHECKLIST_REWARD_CENTS[id] : 0,
  }));
  const totalRewardCents = steps.reduce((sum, step) => sum + step.rewardCents, 0);
  const earnedRewardCents = steps.reduce(
    (sum, step) => sum + (step.completed ? step.rewardCents : 0),
    0,
  );

  return {
    eligible: true,
    creditsEnabled,
    totalRewardCents,
    earnedRewardCents,
    steps,
  };
}
