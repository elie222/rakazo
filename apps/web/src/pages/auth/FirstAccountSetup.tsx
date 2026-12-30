import { Trans } from "@lingui/react/macro";
import { MAX_PASSWORD_LENGTH, MIN_FIRST_ACCOUNT_PASSWORD_LENGTH } from "@rakazo/core";
import {
  Button,
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  Input,
} from "@rakazo/ui-web";
import type { ReactNode } from "react";

export function FirstAccountSetupFields({
  setupToken,
  email,
  password,
  error,
  pending,
  emailTypoHint,
  onEmailChange,
  onEmailBlur,
  onPasswordChange,
}: {
  setupToken: string | null;
  email: string;
  password: string;
  error: string | null;
  pending: boolean;
  emailTypoHint: ReactNode;
  onEmailChange: (value: string) => void;
  onEmailBlur: () => void;
  onPasswordChange: (value: string) => void;
}) {
  const setupError = error ? <FieldError className="mt-3">{error}</FieldError> : null;

  if (!setupToken) {
    return (
      <>
        {setupError ?? (
          <p className="text-center text-body text-muted-foreground">
            <Trans>Open the setup link from your server.</Trans>
          </p>
        )}
        <a
          className="text-body text-muted-foreground underline"
          href="https://github.com/elie222/rakazo/blob/main/docs/self-host-accounts.md#first-account-setup-link"
        >
          <Trans>Get a setup link</Trans>
        </a>
      </>
    );
  }

  return (
    <>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="setup-email">
            <Trans>Email</Trans>
          </FieldLabel>
          <Input
            id="setup-email"
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(event) => onEmailChange(event.target.value)}
            onBlur={onEmailBlur}
          />
          {emailTypoHint}
        </Field>
        <Field>
          <FieldLabel htmlFor="setup-password">
            <Trans>Password</Trans>
          </FieldLabel>
          <Input
            id="setup-password"
            type="password"
            autoComplete="new-password"
            required
            minLength={MIN_FIRST_ACCOUNT_PASSWORD_LENGTH}
            maxLength={MAX_PASSWORD_LENGTH}
            aria-describedby="setup-password-hint"
            value={password}
            onChange={(event) => onPasswordChange(event.target.value)}
          />
          <FieldDescription id="setup-password-hint">
            <Trans>At least {MIN_FIRST_ACCOUNT_PASSWORD_LENGTH} characters</Trans>
          </FieldDescription>
        </Field>
      </FieldGroup>
      {setupError}
      <Button className="mt-3 w-full" type="submit" disabled={pending}>
        <Trans>Create account</Trans>
      </Button>
    </>
  );
}
