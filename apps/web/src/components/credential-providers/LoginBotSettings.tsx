import { Trans, useLingui } from "@lingui/react/macro";
import { Button, SectionHeading } from "@rakazo/ui-web";
import { useState } from "react";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import { ConfirmDialog } from "../ConfirmDialog";
import { useCredentialProviders, useLoginBot, useProviderCache } from "./queries";

/**
 * Bot settings → Make this a login bot: the only kind of bot a credential provider fills on
 * while its strict fills are on. Shown only where the deployment names a provider for this person.
 */
export function LoginBotSettings({ botId }: { botId: string }) {
  const { t, i18n } = useLingui();
  const rpc = useSpaceRpc();
  const cache = useProviderCache();
  const available = useCredentialProviders().data?.available === true;
  const loginBot = useLoginBot(botId, available).data;
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!available || !loginBot) return null;

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const make = () =>
    run(async () => {
      await cache.loginBot(await rpc.credentialProviders.makeLoginBot({ botId }));
      setConfirming(false);
    });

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
                  setError(null);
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
          description={t`This turns off its shell, file-writing, desktop and image tools, and deletes the files on its computer. Credential providers then fill logins on it.`}
          busy={busy}
          error={error}
          onConfirm={() => void make()}
          confirmLabel={<Trans>Make this a login bot</Trans>}
        />
      ) : null}
    </section>
  );
}
