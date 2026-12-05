import { Trans, useLingui } from "@lingui/react/macro";
import { Button, SectionHeading } from "@rakazo/ui-web";
import { useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { useLab } from "../../lib/use-lab";
import { ConfirmDialog } from "../ConfirmDialog";
import { useCredentialProviders, useLoginBot, useProviderCache } from "./queries";

/**
 * Bot settings → Make this a login bot: the only kind of bot a credential provider fills on, or
 * texted codes are typed for. Shown where the deployment names a provider for this person, or
 * where they turned on Texted codes in Labs.
 */
export function LoginBotSettings({ botId }: { botId: string }) {
  const { t, i18n } = useLingui();
  const cache = useProviderCache();
  const providers = useCredentialProviders().data?.available === true;
  const textedCodes = useLab("texted_codes");
  const available = providers || textedCodes;
  const loginBot = useLoginBot(botId, available).data;
  const [confirming, setConfirming] = useState(false);
  const queries = useSpaceQueries();
  const make = useSave({
    save: (_, rpc) => rpc.credentialProviders.makeLoginBot({ botId }),
    // The server turned the bot's code-capable tools off, so the tool switches read the bot again.
    stale: () => [queries.bots.list.key()],
    onSaved: async (made) => {
      await cache.loginBot(made);
      setConfirming(false);
    },
  });
  if (!available || !loginBot) return null;
  const busy = make.pending;
  const error = make.error ? errorText(make.error) : null;

  const since = loginBot.at
    ? new Date(loginBot.at).toLocaleDateString(i18n.locale || "en", {
        month: "short",
        day: "numeric",
      })
    : "";
  return (
    <section data-testid="login-bot">
      <SectionHeading variant="label" className="mb-2">
        <Trans>Login bot</Trans>
      </SectionHeading>
      <div className="overflow-hidden rounded-xl bg-muted/50 text-body">
        <div className="flex min-h-11 flex-col items-start justify-center gap-1 px-4 py-2">
          {loginBot.attested ? (
            <span data-testid="login-bot-state" className="text-foreground">
              {t`On since ${since}`}
            </span>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="login-bot-make"
                disabled={busy}
                onClick={() => {
                  make.reset();
                  setConfirming(true);
                }}
              >
                <Trans>Make this a login bot</Trans>
              </Button>
              <p className="text-body-sm text-muted-foreground">
                <Trans>
                  Needs its own Private computer in a Space you don't share, and no run in progress.
                </Trans>
              </p>
            </>
          )}
        </div>
      </div>
      {error && !confirming ? (
        <p role="alert" className="mt-2 text-body-sm text-destructive">
          {error}
        </p>
      ) : null}
      {confirming ? (
        <ConfirmDialog
          onCancel={() => setConfirming(false)}
          title={t`Make this a login bot`}
          description={
            providers
              ? t`This turns off its shell, file-writing, desktop and image tools, and deletes the files on its computer. Credential providers then fill logins on it.`
              : t`This turns off its shell, file-writing, desktop and image tools, and deletes the files on its computer. Texted codes are then typed for it.`
          }
          busy={busy}
          error={error}
          onConfirm={() => make.run()}
          confirmLabel={<Trans>Make this a login bot</Trans>}
        />
      ) : null}
    </section>
  );
}
