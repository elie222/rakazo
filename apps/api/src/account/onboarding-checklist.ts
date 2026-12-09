import type { Actor, OnboardingChecklist, OnboardingChecklistStepId } from "@rakazo/contracts";
import {
  FIRST_BOT_SPAWN_KEY,
  ONBOARDING_CHECKLIST_REWARD_CENTS,
  ONBOARDING_CHECKLIST_STEP_IDS,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { grantOnboardingReward, hasBillingAccess } from "@rakazo/db";
import type { RouterDeps } from "../router.js";

const ONBOARDING_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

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
    deps.prisma.user.findUnique({ where: { id: actor.userId }, select: { createdAt: true } }),
    deps.prisma.space.findUnique({
      where: { id: actor.spaceId },
      select: {
        organizationId: true,
        organization: {
          select: { billing: { select: { status: true, cancelAtPeriodEnd: true } } },
        },
      },
    }),
  ]);

  const eligible = Boolean(
    user && now.getTime() - user.createdAt.getTime() <= ONBOARDING_WINDOW_MS,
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

  const [firstMessage, connectedApp, routine, extraBot] = await Promise.all([
    deps.prisma.message.findFirst({
      where: { role: "user", thread: { spaceId: actor.spaceId } },
      select: { id: true },
    }),
    deps.prisma.connection.findFirst({
      where: { spaceId: actor.spaceId, status: "connected" },
      select: { id: true },
    }),
    deps.prisma.routine.findFirst({
      where: { spaceId: actor.spaceId },
      select: { id: true },
    }),
    deps.prisma.bot.findFirst({
      where: {
        spaceId: actor.spaceId,
        archivedAt: null,
        OR: [{ spawnKey: null }, { spawnKey: { not: FIRST_BOT_SPAWN_KEY } }],
      },
      select: { id: true },
    }),
  ]);

  const completedMap: Record<OnboardingChecklistStepId, boolean> = {
    first_message: Boolean(firstMessage),
    connect_app: Boolean(connectedApp),
    create_routine: Boolean(routine),
    second_bot: Boolean(extraBot),
  };

  const organizationId = space?.organizationId ?? null;
  const billing = space?.organization?.billing ?? null;
  const creditsEnabled = Boolean(
    deps.billingEnabled &&
      organizationId &&
      billing &&
      hasBillingAccess(billing.status) &&
      !billing.cancelAtPeriodEnd,
  );

  if (creditsEnabled && organizationId) {
    for (const stepId of ONBOARDING_CHECKLIST_STEP_IDS) {
      if (!completedMap[stepId]) continue;
      const rewardCents = ONBOARDING_CHECKLIST_REWARD_CENTS[stepId];
      const outcome = await grantOnboardingReward(
        deps.prisma,
        { organizationId, userId: actor.userId, stepId, rewardCents },
        now,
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
