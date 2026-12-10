import { Trans, useLingui } from "@lingui/react/macro";
import type { SignupSurvey as SignupSurveyAnswers } from "@rakazo/contracts";
import {
  SIGNUP_SURVEY_TEAM_SIZES,
  signupSurveyAsksTeamSize,
  signupSurveyTeamSizeLabel,
} from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import {
  Button,
  Field,
  FieldLabel,
  Input,
  OptionSelect,
  SectionHeading,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
  toast,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useSignOut } from "../../lib/auth/sign-out";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { AccountMenu } from "./AccountMenu";

type Use = NonNullable<SignupSurveyAnswers["use"]>;
type TeamSize = NonNullable<SignupSurveyAnswers["teamSize"]>;

const TEAM_SIZE_OPTIONS = SIGNUP_SURVEY_TEAM_SIZES.map((value) => ({
  value,
  label: signupSurveyTeamSizeLabel(value),
}));

type WalkthroughStep = "team" | "routines" | "models" | "use" | "team-size" | "source" | "reason";

const ALL_WALKTHROUGH_STEPS: readonly WalkthroughStep[] = [
  "team",
  "routines",
  "models",
  "use",
  "team-size",
  "source",
  "reason",
];

function parseWalkthroughStep(raw: string | null): WalkthroughStep | null {
  return raw && (ALL_WALKTHROUGH_STEPS as readonly string[]).includes(raw)
    ? (raw as WalkthroughStep)
    : null;
}

export function SignupSurvey({ onDone }: { onDone: () => void }) {
  const queries = useSpaceQueries();
  const me = useQuery(queries.me.queryOptions()).data;
  if (me?.onboardingWalkthrough) return <WalkthroughSignupSurvey onDone={onDone} />;
  return <ClassicSignupSurvey onDone={onDone} />;
}

function ClassicSignupSurvey({ onDone }: { onDone: () => void }) {
  const { t } = useLingui();
  const fieldId = useId();
  const [reason, setReason] = useState("");
  const [use, setUse] = useState<Use | null>(null);
  const [teamSize, setTeamSize] = useState<TeamSize | null>(null);
  const [source, setSource] = useState("");

  const queries = useSpaceQueries();
  const survey = useSave<SignupSurveyAnswers>({
    save: (answers, rpc) => bestEffort("save signup survey", rpc.onboarding.signupSurvey(answers)),
    stale: [queries.me.queryKey(), queries.bootstrap.queryKey({ input: {} })],
    onSaved: () => onDone(),
  });

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        survey.run({
          reason: reason.trim() || undefined,
          use: use ?? undefined,
          teamSize: signupSurveyAsksTeamSize(use ?? undefined)
            ? (teamSize ?? undefined)
            : undefined,
          source: source.trim() || undefined,
        });
      }}
    >
      <h1 className="text-display font-medium text-foreground">
        <Trans>Welcome to Rakazo</Trans>
      </h1>
      <p id={`${fieldId}-use`} className="mt-8 text-body font-medium text-foreground">
        <Trans>How will you use Rakazo?</Trans>
      </p>
      <ToggleGroup
        aria-labelledby={`${fieldId}-use`}
        value={use ? [use] : []}
        onValueChange={([next]) => setUse((next as Use | undefined) ?? null)}
        spacing={1}
        variant="segmented"
        className="mt-2 grid w-full grid-cols-3"
      >
        <ToggleGroupItem value="personal" className="text-body">
          <Trans>Personal</Trans>
        </ToggleGroupItem>
        <ToggleGroupItem value="work" className="text-body">
          <Trans>Work</Trans>
        </ToggleGroupItem>
        <ToggleGroupItem value="both" className="text-body">
          <Trans>Both</Trans>
        </ToggleGroupItem>
      </ToggleGroup>
      {signupSurveyAsksTeamSize(use ?? undefined) ? (
        <>
          <label
            htmlFor={`${fieldId}-team-size`}
            className="mt-6 block text-body font-medium text-foreground"
          >
            <Trans>How big is your team?</Trans>
          </label>
          <OptionSelect
            id={`${fieldId}-team-size`}
            value={teamSize}
            options={TEAM_SIZE_OPTIONS}
            onValueChange={setTeamSize}
            className="mt-2"
          />
        </>
      ) : null}
      <label
        htmlFor={`${fieldId}-source`}
        className="mt-6 block text-body font-medium text-foreground"
      >
        <Trans>How did you hear about us?</Trans>
      </label>
      <Input
        id={`${fieldId}-source`}
        value={source}
        onChange={(event) => setSource(event.target.value)}
        maxLength={500}
        className="mt-2"
      />
      <label
        htmlFor={`${fieldId}-reason`}
        className="mt-6 block text-body font-medium text-foreground"
      >
        <Trans>What do you most want Rakazo to help with?</Trans>
      </label>
      <Textarea
        id={`${fieldId}-reason`}
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        maxLength={2000}
        rows={3}
        placeholder={t`Optional`}
        className="mt-2"
      />
      <Button type="submit" className="mt-8">
        <Trans>Continue</Trans>
      </Button>
    </form>
  );
}

function WalkthroughSignupSurvey({ onDone }: { onDone: () => void }) {
  const { t } = useLingui();
  const fieldId = useId();
  const [searchParams, setSearchParams] = useSearchParams();
  const [use, setUse] = useState<Use | null>(null);
  const [teamSize, setTeamSize] = useState<TeamSize | null>(null);
  const [source, setSource] = useState("");
  const [reason, setReason] = useState("");

  const queries = useSpaceQueries();
  const survey = useSave<SignupSurveyAnswers>({
    save: (answers, rpc) => bestEffort("save signup survey", rpc.onboarding.signupSurvey(answers)),
    stale: [queries.me.queryKey(), queries.bootstrap.queryKey({ input: {} })],
    onSaved: () => onDone(),
  });

  const steps: WalkthroughStep[] = [
    "team",
    "routines",
    "models",
    "use",
    ...(signupSurveyAsksTeamSize(use ?? undefined) ? (["team-size"] as const) : []),
    "source",
    "reason",
  ];
  const currentStep = parseWalkthroughStep(searchParams.get("step")) ?? "team";
  const currentIndex = Math.max(0, steps.indexOf(currentStep));

  const uses: { key: Use; label: string }[] = [
    { key: "personal", label: t`Personal` },
    { key: "work", label: t`Work` },
    { key: "both", label: t`Both` },
  ];

  function goTo(step: WalkthroughStep) {
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set("step", step);
    setSearchParams(nextParams);
  }

  function submit() {
    survey.run({
      reason: reason.trim() || undefined,
      use: use ?? undefined,
      teamSize: signupSurveyAsksTeamSize(use ?? undefined) ? (teamSize ?? undefined) : undefined,
      source: source.trim() || undefined,
    });
  }

  function next() {
    if (currentIndex >= steps.length - 1) {
      submit();
      return;
    }
    const nextStep = steps[currentIndex + 1];
    if (nextStep) goTo(nextStep);
  }

  const isIntro = currentStep === "team" || currentStep === "routines" || currentStep === "models";

  return (
    <div className="mx-auto flex min-h-[75vh] max-w-[440px] flex-col justify-center py-8">
      <div>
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
            <SectionHeading
              as="h2"
              className="text-[30px] leading-tight font-semibold tracking-tight"
            >
              <Trans>Meet your AI team</Trans>
            </SectionHeading>
            <p className="mt-3 max-w-[340px] text-[16px] leading-relaxed text-muted-foreground">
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
            <SectionHeading
              as="h2"
              className="text-[30px] leading-tight font-semibold tracking-tight"
            >
              <Trans>Set routines, stay in flow</Trans>
            </SectionHeading>
            <p className="mt-3 max-w-[340px] text-[16px] leading-relaxed text-muted-foreground">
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
            <SectionHeading
              as="h2"
              className="text-[30px] leading-tight font-semibold tracking-tight"
            >
              <Trans>Use your own AI or ours</Trans>
            </SectionHeading>
            <p className="mt-3 max-w-[340px] text-[16px] leading-relaxed text-muted-foreground">
              <Trans>
                Use your ChatGPT or Claude subscription, add an API key, or buy AI credits.
              </Trans>
            </p>
          </div>
        ) : null}

        {currentStep === "use" ? (
          <div>
            <SectionHeading
              as="h2"
              className="text-[28px] leading-tight font-semibold tracking-tight"
            >
              <Trans>How will you use Rakazo?</Trans>
            </SectionHeading>
            <div className="mt-7 grid gap-3">
              {uses.map((choice) => {
                const active = use === choice.key;
                return (
                  <button
                    key={choice.key}
                    type="button"
                    onClick={() => {
                      setUse(choice.key);
                      if (!signupSurveyAsksTeamSize(choice.key)) {
                        setTeamSize(null);
                        goTo("source");
                      } else {
                        goTo("team-size");
                      }
                    }}
                    className={`flex items-center justify-between rounded-2xl border px-5 py-4 text-left text-[16px] font-medium transition-colors ${
                      active
                        ? "border-foreground bg-foreground text-background"
                        : "border-border bg-transparent text-foreground hover:bg-muted/60"
                    }`}
                  >
                    <span>{choice.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        {currentStep === "team-size" ? (
          <div>
            <SectionHeading
              as="h2"
              className="text-[28px] leading-tight font-semibold tracking-tight"
            >
              <Trans>How big is your team?</Trans>
            </SectionHeading>
            <div className="mt-7 grid gap-3">
              {TEAM_SIZE_OPTIONS.map((choice) => {
                const active = teamSize === choice.value;
                return (
                  <button
                    key={choice.value}
                    type="button"
                    onClick={() => {
                      setTeamSize(choice.value);
                      goTo("source");
                    }}
                    className={`flex items-center justify-between rounded-2xl border px-5 py-4 text-left text-[16px] font-medium transition-colors ${
                      active
                        ? "border-foreground bg-foreground text-background"
                        : "border-border bg-transparent text-foreground hover:bg-muted/60"
                    }`}
                  >
                    <span>{choice.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        {currentStep === "source" ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              next();
            }}
          >
            <Field>
              <FieldLabel
                htmlFor={`${fieldId}-source`}
                className="text-[28px] leading-tight font-semibold tracking-tight"
              >
                <Trans>How did you hear about us?</Trans>
              </FieldLabel>
              <Input
                id={`${fieldId}-source`}
                autoFocus
                size="xl"
                value={source}
                onChange={(event) => setSource(event.target.value)}
                placeholder={t`Friend, X, search…`}
                maxLength={500}
                className="mt-5"
              />
            </Field>
          </form>
        ) : null}

        {currentStep === "reason" ? (
          <Field>
            <FieldLabel
              htmlFor={`${fieldId}-reason`}
              className="text-[28px] leading-tight font-semibold tracking-tight"
            >
              <Trans>What do you most want Rakazo to help with?</Trans>
            </FieldLabel>
            <Textarea
              id={`${fieldId}-reason`}
              autoFocus
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              maxLength={2000}
              rows={4}
              placeholder={t`Optional`}
              className="mt-5 text-[16px]"
            />
          </Field>
        ) : null}
      </div>

      <div className="mt-9">
        {isIntro ? (
          <button
            type="button"
            onClick={next}
            className="flex h-13 w-full items-center justify-center rounded-full bg-foreground text-[16px] font-medium text-background transition-opacity hover:opacity-90 active:opacity-80"
          >
            {currentStep === "models" ? <Trans>Get started</Trans> : <Trans>Next</Trans>}
          </button>
        ) : currentStep === "source" || currentStep === "reason" ? (
          <button
            type="button"
            onClick={next}
            className="flex h-13 w-full items-center justify-center rounded-full bg-foreground text-[16px] font-medium text-background transition-opacity hover:opacity-90 active:opacity-80"
          >
            <Trans>Continue</Trans>
          </button>
        ) : (
          <button
            type="button"
            onClick={next}
            className="mx-auto block py-2.5 text-[15px] font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            <Trans>Skip</Trans>
          </button>
        )}
      </div>
    </div>
  );
}

export function PrePaymentSignupSurvey({ onDone }: { onDone: () => void }) {
  const { signingOut, logOut } = useSignOut("/sign-in", toast.error);
  return (
    <div className="min-h-full bg-background px-6 py-12" data-rakazo-surface="onboarding">
      <AccountMenu signingOut={signingOut} onLogOut={() => void logOut()} />
      <div className="mx-auto w-full max-w-[560px]">
        <SignupSurvey onDone={onDone} />
      </div>
    </div>
  );
}
