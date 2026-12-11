import * as z from "zod";

export const ONBOARDING_CHECKLIST_STEP_IDS = [
  "first_message",
  "connect_app",
  "create_routine",
  "second_bot",
] as const;

export const OnboardingChecklistStepIdSchema = z.enum(ONBOARDING_CHECKLIST_STEP_IDS);
export type OnboardingChecklistStepId = z.infer<typeof OnboardingChecklistStepIdSchema>;

export const ONBOARDING_CHECKLIST_REWARD_CENTS: Record<OnboardingChecklistStepId, number> = {
  first_message: 200,
  connect_app: 200,
  create_routine: 200,
  second_bot: 200,
};

const OnboardingChecklistStepSchema = z.object({
  id: OnboardingChecklistStepIdSchema,
  completed: z.boolean(),
  rewardCents: z.number().int().nonnegative(),
});

export const OnboardingChecklistSchema = z.object({
  eligible: z.boolean(),
  creditsEnabled: z.boolean(),
  totalRewardCents: z.number().int().nonnegative(),
  earnedRewardCents: z.number().int().nonnegative(),
  steps: z.array(OnboardingChecklistStepSchema),
});
export type OnboardingChecklist = z.infer<typeof OnboardingChecklistSchema>;
