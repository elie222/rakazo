import type { Actor, OnboardingChecklist, OnboardingChecklistStepId } from "@rakazo/contracts";
import {
  ONBOARDING_CHECKLIST_REWARD_CENTS,
  ONBOARDING_CHECKLIST_STEP_IDS,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { grantOnboardingReward, hasBillingAccess, onboardingRewardSource } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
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
        isDefault: true,
        createdByUserId: true,
        organizationId: true,
        organization: {
          select: { billing: { select: { status: true, cancelAtPeriodEnd: true } } },
        },
      },
    }),
  ]);

  // Only show and reward the checklist in the user's own default Space so invited teammates
  // joining an established workspace cannot claim rewards for existing work.
  const eligible = Boolean(
    user &&
      space?.isDefault &&
      space.createdByUserId === actor.userId &&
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

  const [firstMessage, connectedApp, routine, botCount] = await Promise.all([
    deps.prisma.message.findFirst({
      where: { role: "user", authorUserId: actor.userId, thread: { spaceId: actor.spaceId } },
      select: { id: true },
    }),
    deps.prisma.connection.findFirst({
      where: { spaceId: actor.spaceId, userId: actor.userId, status: "connected" },
      select: { id: true },
    }),
    deps.prisma.routine.findFirst({
      where: { spaceId: actor.spaceId, userId: actor.userId },
      select: { id: true },
    }),
    deps.prisma.bot.count({
      where: { spaceId: actor.spaceId, userId: actor.userId, archivedAt: null },
    }),
  ]);

  const completedMap: Record<OnboardingChecklistStepId, boolean> = {
    first_message: Boolean(firstMessage),
    connect_app: Boolean(connectedApp),
    create_routine: Boolean(routine),
    second_bot: botCount >= 2,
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
    const completedSteps = ONBOARDING_CHECKLIST_STEP_IDS.filter((stepId) => completedMap[stepId]);
    if (completedSteps.length > 0) {
      // One read-only check skips already-credited steps without taking ledger locks on refresh.
      const existing = await deps.prisma.modelCreditEntry.findMany({
        where: {
          source: {
            in: completedSteps.map((stepId) => onboardingRewardSource(actor.userId, stepId)),
          },
        },
        select: { source: true },
      });
      const alreadyCredited = new Set(existing.map((entry) => entry.source));
      for (const stepId of completedSteps) {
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
