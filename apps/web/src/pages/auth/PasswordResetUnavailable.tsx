import { Trans } from "@lingui/react/macro";

export function PasswordResetUnavailable() {
  return (
    <div className="w-full space-y-3 text-center text-body text-muted-foreground">
      <p>
        <Trans>
          Password reset emails aren’t enabled on this server because outgoing email isn’t
          configured.
        </Trans>
      </p>
      <p>
        <Trans>
          Ask your server administrator for help, or configure an email provider on the server to
          enable password resets.
        </Trans>
      </p>
      <p>
        <a
          href="https://github.com/elie222/rakazo/blob/main/docs/self-host-accounts.md#verification-and-password-recovery-email"
          target="_blank"
          rel="noreferrer"
          className="font-medium text-foreground underline"
        >
          <Trans>Email setup guide</Trans>
        </a>
      </p>
    </div>
  );
}
