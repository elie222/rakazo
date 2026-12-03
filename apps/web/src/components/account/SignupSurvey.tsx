import { Trans, useLingui } from "@lingui/react/macro";
import type { SignupSurvey as SignupSurveyAnswers } from "@rakazo/contracts";
import {
  SIGNUP_SURVEY_TEAM_SIZES,
  signupSurveyAsksTeamSize,
  signupSurveyTeamSizeLabel,
} from "@rakazo/contracts";
import {
  Button,
  Input,
  OptionSelect,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
  toast,
} from "@rakazo/ui-web";
import { useId, useState } from "react";
import { useSignOut } from "../../lib/auth/sign-out";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { AccountMenu } from "./AccountMenu";

type Use = NonNullable<SignupSurveyAnswers["use"]>;
type TeamSize = NonNullable<SignupSurveyAnswers["teamSize"]>;

const TEAM_SIZE_OPTIONS = SIGNUP_SURVEY_TEAM_SIZES.map((value) => ({
  value,
  label: signupSurveyTeamSizeLabel(value),
}));

export function SignupSurvey({ onDone }: { onDone: () => void }) {
  const { t } = useLingui();
  const fieldId = useId();
  const [reason, setReason] = useState("");
  const [use, setUse] = useState<Use | null>(null);
  const [teamSize, setTeamSize] = useState<TeamSize | null>(null);
  const [source, setSource] = useState("");

  const queries = useSpaceQueries();
  const survey = useSave<SignupSurveyAnswers>({
    save: (answers, rpc) => rpc.onboarding.signupSurvey(answers),
    stale: [queries.me.queryKey(), queries.bootstrap.queryKey({ input: {} })],
    onSaved: onDone,
    // Optional answers never prevent someone from continuing.
    onFailed: onDone,
    closesScreen: true,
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
      <Button type="submit" className="mt-8" disabled={survey.pending}>
        <Trans>Continue</Trans>
      </Button>
    </form>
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
