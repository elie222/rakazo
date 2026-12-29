import { Trans, useLingui } from "@lingui/react/macro";
import type {
  SignupSurvey as SignupSurveyAnswers,
  SignupSurveySource,
  SignupWalkthroughStep,
} from "@rakazo/contracts";
import {
  SIGNUP_SURVEY_SOURCE_MAX,
  SIGNUP_SURVEY_TEAM_SIZE_CHOICES,
  signupSurveyAnswers,
  signupSurveyAsksTeamSize,
  signupSurveySourceValue,
  signupWalkthrough,
} from "@rakazo/contracts";
import { signupSourceChoices, signupUseChoices } from "@rakazo/i18n/signup-survey";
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
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useSave, useSpaceQueries } from "../../lib/query/query";

type Use = NonNullable<SignupSurveyAnswers["use"]>;
type TeamSize = NonNullable<SignupSurveyAnswers["teamSize"]>;

const TEAM_SIZE_OPTIONS = SIGNUP_SURVEY_TEAM_SIZE_CHOICES.map(({ key, label }) => ({
  value: key,
  label,
}));

export function SignupSurvey({ onDone }: { onDone: () => void }) {
  const queries = useSpaceQueries();
  const me = useQuery(queries.me.queryOptions());
  if (me.isPending) return null;
  if (me.data?.onboardingWalkthrough) return <WalkthroughSignupSurvey onDone={onDone} />;
  return <ClassicSignupSurvey onDone={onDone} />;
}

function ClassicSignupSurvey({ onDone }: { onDone: () => void }) {
  const { t } = useLingui();
  const fieldId = useId();
  const [reason, setReason] = useState("");
  const [use, setUse] = useState<Use | null>(null);
  const [teamSize, setTeamSize] = useState<TeamSize | null>(null);
  const [sourceChoice, setSourceChoice] = useState<SignupSurveySource | null>(null);
  const [otherSource, setOtherSource] = useState("");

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
        survey.run(
          signupSurveyAnswers({
            reason,
            source: signupSurveySourceValue(sourceChoice ?? undefined, otherSource),
            use: use ?? undefined,
            teamSize: teamSize ?? undefined,
          }),
        );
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
        {signupUseChoices().map(({ key, label }) => (
          <ToggleGroupItem key={key} value={key} className="text-body">
            {label}
          </ToggleGroupItem>
        ))}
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
      <p id={`${fieldId}-source`} className="mt-6 text-body font-medium text-foreground">
        <Trans>How did you hear about us?</Trans>
      </p>
      <SourcePicker
        labelId={`${fieldId}-source`}
        choice={sourceChoice}
        otherSource={otherSource}
        onChoiceChange={setSourceChoice}
        onOtherSourceChange={setOtherSource}
        density="compact"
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
  const [sourceChoice, setSourceChoice] = useState<SignupSurveySource | null>(null);
  const [otherSource, setOtherSource] = useState("");
  const [reason, setReason] = useState("");

  const queries = useSpaceQueries();
  const survey = useSave<SignupSurveyAnswers>({
    save: (answers, rpc) => bestEffort("save signup survey", rpc.onboarding.signupSurvey(answers)),
    stale: [queries.me.queryKey(), queries.bootstrap.queryKey({ input: {} })],
    onSaved: () => onDone(),
  });

  const { currentStep, isIntro, nextStep } = signupWalkthrough(
    searchParams.get("step"),
    use ?? undefined,
  );

  const uses = signupUseChoices();

  function goTo(step: SignupWalkthroughStep) {
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set("step", step);
    setSearchParams(nextParams);
  }

  function submit() {
    survey.run(
      signupSurveyAnswers({
        reason,
        source: signupSurveySourceValue(sourceChoice ?? undefined, otherSource),
        use: use ?? undefined,
        teamSize: teamSize ?? undefined,
      }),
    );
  }

  function next() {
    if (nextStep) goTo(nextStep);
    else submit();
  }

  function skip() {
    if (currentStep === "use") {
      setUse(null);
      setTeamSize(null);
      goTo("source");
      return;
    }
    if (currentStep === "team-size") {
      setTeamSize(null);
      goTo("source");
      return;
    }
    next();
  }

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

        {currentStep === "use" ? (
          <div>
            <SectionHeading as="h2" className="text-heading1 font-semibold">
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
                    className={`flex items-center justify-between rounded-2xl border px-5 py-4 text-left text-body-lg font-medium transition-colors ${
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
            <SectionHeading as="h2" className="text-heading1 font-semibold">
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
                    className={`flex items-center justify-between rounded-2xl border px-5 py-4 text-left text-body-lg font-medium transition-colors ${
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
            <SectionHeading
              id={`${fieldId}-source`}
              as="h2"
              className="text-heading1 font-semibold"
            >
              <Trans>How did you hear about us?</Trans>
            </SectionHeading>
            <SourcePicker
              labelId={`${fieldId}-source`}
              choice={sourceChoice}
              otherSource={otherSource}
              onChoiceChange={setSourceChoice}
              onOtherSourceChange={setOtherSource}
              density="spacious"
            />
          </form>
        ) : null}

        {currentStep === "reason" ? (
          <Field>
            <FieldLabel htmlFor={`${fieldId}-reason`} className="text-heading1 font-semibold">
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
              className="mt-5 text-body-lg"
            />
          </Field>
        ) : null}
      </div>

      <div className="mt-9">
        {isIntro ? (
          <button
            type="button"
            onClick={next}
            className="flex h-13 w-full items-center justify-center rounded-full bg-foreground text-body-lg font-medium text-background transition-opacity hover:opacity-90 active:opacity-80"
          >
            {currentStep === "models" ? <Trans>Get started</Trans> : <Trans>Next</Trans>}
          </button>
        ) : currentStep === "source" || currentStep === "reason" ? (
          <button
            type="button"
            onClick={next}
            className="flex h-13 w-full items-center justify-center rounded-full bg-foreground text-body-lg font-medium text-background transition-opacity hover:opacity-90 active:opacity-80"
          >
            <Trans>Continue</Trans>
          </button>
        ) : (
          <button
            type="button"
            onClick={skip}
            className="mx-auto block py-2.5 text-body-lg font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            <Trans>Skip</Trans>
          </button>
        )}
      </div>
    </div>
  );
}

function SourcePicker({
  labelId,
  choice,
  otherSource,
  onChoiceChange,
  onOtherSourceChange,
  density,
}: {
  labelId: string;
  choice: SignupSurveySource | null;
  otherSource: string;
  onChoiceChange: (next: SignupSurveySource | null) => void;
  onOtherSourceChange: (next: string) => void;
  density: "compact" | "spacious";
}) {
  const { t } = useLingui();
  const choices = signupSourceChoices();
  const spacious = density === "spacious";
  return (
    <div className={spacious ? "mt-6" : "mt-2"}>
      <fieldset aria-labelledby={labelId} className="flex flex-wrap gap-2">
        {choices.map((option) => {
          const active = choice === option.key;
          return (
            <button
              key={option.key}
              type="button"
              aria-pressed={active}
              onClick={() => onChoiceChange(active ? null : option.key)}
              className={`rounded-full border font-medium transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 ${
                spacious ? "px-4 py-2 text-body" : "px-3 py-1.5 text-body-sm"
              } ${
                active
                  ? "border-foreground bg-foreground text-background"
                  : "border-border bg-transparent text-foreground hover:bg-muted/60"
              }`}
            >
              {option.label}
            </button>
          );
        })}
      </fieldset>
      {choice === "other" ? (
        <Input
          autoFocus
          size={spacious ? "xl" : "default"}
          value={otherSource}
          onChange={(event) => onOtherSourceChange(event.target.value)}
          placeholder={t`Where did you hear about us?`}
          aria-label={t`Where did you hear about us?`}
          maxLength={SIGNUP_SURVEY_SOURCE_MAX}
          className="mt-3"
        />
      ) : null}
    </div>
  );
}
