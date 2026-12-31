import { Trans } from "@lingui/react/macro";
import type { SignupWalkthroughStep } from "@rakazo/contracts";
import { signupWalkthrough } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { Button, SectionHeading } from "@rakazo/ui-web";
import { useEffect, useState } from "react";
import { analyticsSurface } from "../../lib/platform/desktop";
import { rpc } from "../../lib/query/rpc";

export function PlanIntro({ onDone }: { onDone: () => void }) {
  const [currentStep, setStep] = useState<SignupWalkthroughStep>("team");
  const { nextStep } = signupWalkthrough(currentStep, undefined);
  useEffect(() => {
    void bestEffort(
      "report plan intro",
      Promise.resolve().then(() =>
        rpc.analytics.screen({ screen: "plan_intro", surface: analyticsSurface() }),
      ),
    );
  }, []);
  return (
    <main className="mx-auto flex min-h-dvh max-w-[440px] flex-col justify-center px-6 py-8">
      <div aria-live="polite">
        {currentStep === "team" ? (
          <div className="flex flex-col items-center text-center">
            <div className="mb-8 flex items-end justify-center">
              <img
                src="/onboarding/account-manager.webp"
                alt=""
                className="-mr-4 h-28 w-28 object-contain"
              />
              <img
                src="/onboarding/chief-of-staff.webp"
                alt=""
                className="z-10 h-36 w-36 object-contain"
              />
              <img
                src="/onboarding/coding-agent.webp"
                alt=""
                className="-ml-4 h-28 w-28 object-contain"
              />
            </div>
            <SectionHeading as="h2" className="text-display font-semibold">
              <Trans>Meet your AI team</Trans>
            </SectionHeading>
            <p className="mt-3 max-w-[340px] text-body-lg text-muted-foreground">
              <Trans>Bots that work in their own computer while you're away.</Trans>
            </p>
          </div>
        ) : null}

        {currentStep === "routines" ? (
          <div className="flex flex-col items-center text-center">
            <img
              src="/onboarding/inbox-manager.webp"
              alt=""
              className="mb-8 h-40 w-40 object-contain"
            />
            <SectionHeading as="h2" className="text-display font-semibold">
              <Trans>Set routines, stay in flow</Trans>
            </SectionHeading>
            <p className="mt-3 max-w-[340px] text-body-lg text-muted-foreground">
              <Trans>Schedule daily briefs, inbox triage, and recurring tasks.</Trans>
            </p>
          </div>
        ) : null}

        {currentStep === "models" ? (
          <div className="flex flex-col items-center text-center">
            <img
              src="/onboarding/sales-outbound.webp"
              alt=""
              className="mb-8 h-40 w-40 object-contain"
            />
            <SectionHeading as="h2" className="text-display font-semibold">
              <Trans>Use your own AI or ours</Trans>
            </SectionHeading>
            <p className="mt-3 max-w-[340px] text-body-lg text-muted-foreground">
              <Trans>
                Use your ChatGPT or Claude subscription, add an API key, or buy AI credits.
              </Trans>
            </p>
          </div>
        ) : null}
      </div>
      <div className="mt-9 flex flex-col gap-2">
        <Button
          onClick={() => (currentStep === "models" || !nextStep ? onDone() : setStep(nextStep))}
        >
          {currentStep === "models" ? <Trans>Get started</Trans> : <Trans>Next</Trans>}
        </Button>
        {currentStep !== "models" && (
          <Button variant="ghost" onClick={onDone}>
            <Trans>Skip</Trans>
          </Button>
        )}
      </div>
    </main>
  );
}
