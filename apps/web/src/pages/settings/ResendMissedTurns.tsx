import { Trans, useLingui } from "@lingui/react/macro";
import type { SettingsScope, SpaceMemoryConfig } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useEffect, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Notice } from "../../components/Notice";
import { useSave, useSpaceQueries } from "../../lib/query/query";

type Offer = NonNullable<SpaceMemoryConfig["missedTurns"]>;

export function ResendMissedTurns({
  scope,
  offer,
  connectionLabel,
  disabled,
  onBusyChange,
}: {
  scope: SettingsScope;
  offer: Offer;
  connectionLabel?: string;
  disabled?: boolean;
  onBusyChange: (busy: boolean) => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [confirming, setConfirming] = useState<Offer>();
  const close = () => setConfirming(undefined);
  const resend = useSave({
    save: (token: string, rpc) => rpc.memory.resendMissedTurns({ scope, token }),
    stale: [queries.memory.providerConfig.key()],
    failed: t`Could not resend missed turns`,
    onSaved: close,
    onFailed: close,
  });
  useEffect(() => {
    onBusyChange(resend.pending);
    return () => onBusyChange(false);
  }, [onBusyChange, resend.pending]);

  return (
    <div className="mt-4 space-y-2">
      {connectionLabel ? (
        <p className="text-body-sm text-muted-foreground">{connectionLabel}</p>
      ) : null}
      <Notice tone="warning">
        <Trans>
          The provider refused some chat turns. Check your key or quota before resending.
        </Trans>
      </Notice>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={disabled || resend.pending}
        onClick={() => setConfirming(offer)}
      >
        <Trans>Resend missed turns</Trans>
      </Button>
      {confirming ? (
        <ConfirmDialog
          title={t`Resend missed turns?`}
          description={t`Send this batch of ${confirming.count} from this Space to the current connection, even if its key changed. It may include group messages and replies.`}
          busy={resend.pending}
          variant="default"
          onCancel={close}
          onConfirm={() => resend.run(confirming.token)}
          confirmLabel={t`Resend`}
        />
      ) : null}
    </div>
  );
}
