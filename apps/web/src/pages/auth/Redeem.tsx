import { Trans, useLingui } from "@lingui/react/macro";
import { formatBillingAmount } from "@rakazo/i18n/billing";
import {
  Button,
  cn,
  Field,
  FieldLabel,
  Input,
  InputOTP,
  InputOTPGroup,
  InputOTPSlot,
} from "@rakazo/ui-web";
import { useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { authClient } from "../../lib/auth/auth";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { authErrorText, errorCode, errorText } from "../../lib/query/user-error";
import { AuthFrame, submitClass } from "./Auth";

const OTP_LENGTH = 6;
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
  // Without email codes (an SSO-only server) the refusal itself is the answer.
  const error = verifying
    ? (redeem.error ?? sendOtp.error)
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
          if (otp.length === OTP_LENGTH) submit();
        }}
      >
        <p className="mb-6 text-center text-body-sm text-muted-foreground">
          <Trans>Enter the code sent to {email}</Trans>
        </p>
        <div className="flex w-full justify-center">
          <InputOTP
            aria-label={t({ message: "Code", context: "email sign-in" })}
            maxLength={OTP_LENGTH}
            pattern={"^\\d+$"}
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            value={otp}
            onChange={(value: string) => {
              setOtp(value);
              redeem.reset();
            }}
            onComplete={(value: string) => submit(value)}
          >
            <InputOTPGroup>
              {[0, 1, 2, 3, 4, 5].map((index) => (
                <InputOTPSlot
                  key={index}
                  index={index}
                  className="size-12 text-heading3 first:rounded-l-xl last:rounded-r-xl"
                />
              ))}
            </InputOTPGroup>
          </InputOTP>
        </div>
        {error ? (
          <p role="alert" className="mt-3 self-start text-body-sm text-destructive">
            {errorText(error, t`Could not redeem the code`)}
          </p>
        ) : null}
        <Button
          type="submit"
          size="xl"
          disabled={redeem.pending || otp.length !== OTP_LENGTH}
          className={cn(submitClass, "mt-6")}
        >
          <Trans>Redeem</Trans>
        </Button>
        <Button
          type="button"
          variant="link"
          size="sm"
          disabled={sendOtp.pending}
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
