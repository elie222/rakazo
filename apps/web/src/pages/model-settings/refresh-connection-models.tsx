import { Trans, useLingui } from "@lingui/react/macro";
import type { ModelCredential, SettingsScope } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";

export function RefreshConnectionModels({
  credential,
  scope,
  disabled,
}: {
  credential: ModelCredential;
  scope: SettingsScope;
  disabled: boolean;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [names, setNames] = useState<string[]>([]);
  const refresh = useSave({
    save: (_, rpc) =>
      rpc.models.refreshCliModels({
        provider: credential.provider,
        credentialId: credential.id,
        scope,
      }),
    failed: t`Could not refresh models`,
    stale: [
      queries.models.list.key(),
      queries.models.credentials.key(),
      queries.me.key(),
      queries.models.role.key(),
      queries.models.forRole.key(),
    ],
    onSaved: (result) => setNames(result.affectedNames),
  });
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="secondary"
        disabled={disabled || refresh.pending}
        onClick={() => refresh.run()}
      >
        {refresh.pending ? <Trans>Checking…</Trans> : <Trans>Refresh models</Trans>}
      </Button>
      {names.length ? (
        <p role="status">
          <Trans>Choose another model for {names.join(", ")}.</Trans>
        </p>
      ) : null}
    </>
  );
}
