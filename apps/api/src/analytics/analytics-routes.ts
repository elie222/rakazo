import { bestEffort } from "@rakazo/logging";
import { recordSignInStep } from "../models/model-connect-analytics.js";
import type { RouterContext } from "../routes/context.js";

export function analyticsRoutes({ deps, authed }: RouterContext) {
  return {
    voiceTiming: authed.analytics.voiceTiming.handler(async ({ context, input }) => {
      deps.analytics?.capture(context.actor.userId, { name: "voice_timing", ...input });
      return { ok: true as const };
    }),
    screen: authed.analytics.screen.handler(async ({ context, input }) => {
      deps.analytics?.capture(context.actor.userId, { name: "screen_viewed", ...input });
      return { ok: true as const };
    }),
    changelog: authed.analytics.changelog.handler(async ({ context, input }) => {
      deps.analytics?.capture(context.actor.userId, { name: "product_changelog", ...input });
      return { ok: true as const };
    }),
    onboardingChecklist: authed.analytics.onboardingChecklist.handler(
      async ({ context, input }) => {
        deps.analytics?.capture(context.actor.userId, {
          name: "onboarding_checklist_interacted",
          ...input,
        });
        return { ok: true as const };
      },
    ),
    modelSignInStep: authed.analytics.modelSignInStep.handler(async ({ context, input }) => {
      const signIn = await bestEffort(
        "model sign-in step",
        deps.oauthLogins.pendingSignIn(input.loginId, context.actor),
      );
      if (signIn) recordSignInStep(deps.analytics, signIn, input.step);
      return { ok: true as const };
    }),
  };
}
