import { Trans, useLingui } from "@lingui/react/macro";
import { formatBillingAmount } from "@rakazo/i18n/billing";
import { Button, cn, Field, FieldLabel, Input } from "@rakazo/ui-web";
import { useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { EMAIL_CODE_LENGTH, EmailCodeInput } from "../../components/account/EmailCodeInput";
import { authClient } from "../../lib/auth/auth";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { authErrorText, errorCode, errorText } from "../../lib/query/user-error";
import { AuthFrame, submitClass } from "./Auth";

const UNVERIFIED = "CREDIT_CODE_EMAIL_UNVERIFIED";

export function RedeemPage() {
  const { t, i18n } = useLingui();
  const navigate = useNavigate();
  const queries = useSpaceQueries();
  const user = authClient.useSession().data?.user;
  const email = user?.email ?? "";
  const [code, setCode] = useState(useParams().code ?? "");
  const [otp, setOtp] = useState("");
  const [otpSent, setOtpSent] = useState(false);
  const [added, setAdded] = useState<number | null>(null);

  async function authStep(request: Promise<{ error: unknown }>) {
    const { error } = await request;
    if (error) throw new Error(authErrorText(error, t`Could not continue`));
  }

  const sendOtp = useSave({
    save: () => authStep(authClient.emailOtp.sendVerificationOtp({ email, type: "sign-in" })),
    onSaved: () => setOtpSent(true),
  });
  // Signing in with an emailed code also verifies the address, which redeeming needs.
  const redeem = useSave({
    save: async (input: { code: string; otp?: string }, rpc) => {
      if (input.otp) await authStep(authClient.signIn.emailOtp({ email, otp: input.otp }));
      return rpc.billing.redeemCreditCode({ code: input.code });
    },
    stale: [queries.billing.status.key()],
    onSaved: ({ creditCents }) => setAdded(creditCents),
    onFailed: (error, input) => {
      if (errorCode(error) === UNVERIFIED) sendOtp.run();
      if (input.otp) setOtp("");
    },
  });
  const verifying = otpSent && !user?.emailVerified;
  const submit = (value = otp) => {
    if (!code.trim()) return;
    redeem.run({ code: code.trim(), ...(verifying ? { otp: value } : {}) });
  };
  // The refusal is what opens the code step; without email codes (an SSO-only server) it is the answer.
  const error = verifying
    ? ((errorCode(redeem.error) === UNVERIFIED ? null : redeem.error) ?? sendOtp.error)
    : redeem.error && (errorCode(redeem.error) !== UNVERIFIED || sendOtp.error)
      ? redeem.error
      : null;

  if (added !== null)
    return (
      <AuthFrame
        title={<Trans>{formatBillingAmount(added, "USD", i18n.locale)} in credits added</Trans>}
        onSubmit={(event) => {
          event.preventDefault();
          navigate("/app", { replace: true });
        }}
      >
        <Button type="submit" size="xl" className={submitClass}>
          <Trans>Open Rakazo</Trans>
        </Button>
      </AuthFrame>
    );

  if (verifying)
    return (
      <AuthFrame
        title={<Trans>Check your email</Trans>}
        onSubmit={(event) => {
          event.preventDefault();
          if (otp.length === EMAIL_CODE_LENGTH) submit();
        }}
      >
        <p className="mb-6 text-center text-body-sm text-muted-foreground">
          <Trans>Enter the code sent to {email}</Trans>
        </p>
        <EmailCodeInput
          value={otp}
          disabled={redeem.pending || sendOtp.pending}
          onChange={(value) => {
            setOtp(value);
            redeem.reset();
          }}
          onComplete={(value) => submit(value)}
        />
        {error ? (
          <p role="alert" className="mt-3 self-start text-body-sm text-destructive">
            {errorText(error, t`Could not redeem the code`)}
          </p>
        ) : null}
        <Button
          type="submit"
          size="xl"
          disabled={redeem.pending || sendOtp.pending || otp.length !== EMAIL_CODE_LENGTH}
          className={cn(submitClass, "mt-6")}
        >
          <Trans>Redeem</Trans>
        </Button>
        <Button
          type="button"
          variant="link"
          size="sm"
          disabled={sendOtp.pending || redeem.pending}
          className="mt-3 text-muted-foreground"
          onClick={() => {
            setOtp("");
            redeem.reset();
            sendOtp.run();
          }}
        >
          <Trans>Send a new code</Trans>
        </Button>
      </AuthFrame>
    );

  return (
    <AuthFrame
      title={<Trans>Redeem a code</Trans>}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <Field className="w-full">
        <FieldLabel htmlFor="redeem-code">
          <Trans>Code</Trans>
        </FieldLabel>
        <Input
          id="redeem-code"
          dir="ltr"
          value={code}
          maxLength={64}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          required
          onChange={(event) => {
            setCode(event.target.value);
            redeem.reset();
          }}
        />
      </Field>
      {error ? (
        <p role="alert" className="mt-3 self-start text-body-sm text-destructive">
          {errorText(error, t`Could not redeem the code`)}
        </p>
      ) : null}
      <Button
        type="submit"
        size="xl"
        disabled={redeem.pending || sendOtp.pending || !code.trim()}
        className={cn(submitClass, "mt-6")}
      >
        <Trans>Redeem</Trans>
      </Button>
    </AuthFrame>
  );
}
