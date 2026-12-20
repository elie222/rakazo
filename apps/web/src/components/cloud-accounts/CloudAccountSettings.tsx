import { Trans, useLingui } from "@lingui/react/macro";
import type { CloudAccount } from "@rakazo/contracts";
import { Button, Input, toast } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { ConfirmDialog } from "../ConfirmDialog";
import { SettingsGroup, SettingsRow } from "../settings/SettingsRows";

/** Clouds whose one token runs the server's computers, default model and apps. */
export function CloudAccountSettings({ onChanged }: { onChanged: () => void }) {
  const queries = useSpaceQueries();
  const read = useQuery(queries.cloudAccounts.list.queryOptions());
  if (!read.data?.length) return null;
  return (
    <SettingsGroup as="ul" className="mb-8" data-testid="cloud-accounts">
      {read.data.map((account) => (
        <li key={account.id}>
          <CloudAccountRow account={account} onChanged={onChanged} />
        </li>
      ))}
    </SettingsGroup>
  );
}

function CloudAccountRow({ account, onChanged }: { account: CloudAccount; onChanged: () => void }) {
  const { t } = useLingui();
  const tokenId = useId();
  const queries = useSpaceQueries();
  const [token, setToken] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"replace" | "disconnect" | null>(null);
  const stale = [queries.cloudAccounts.key(), queries.models.key(), queries.me.key()];
  const connect = useSave({
    sensitive: true,
    failed: t`Could not connect ${account.name}`,
    save: (replace: boolean, client) =>
      client.cloudAccounts.connect({ provider: account.id, token: token?.trim() ?? "", replace }),
    stale,
    onSaved: () => {
      setToken(null);
      setConfirm(null);
      onChanged();
      toast.success(t`Connected`);
    },
    onFailed: () => setConfirm(null),
  });
  const disconnect = useSave({
    failed: t`Could not disconnect ${account.name}`,
    save: (_: void, client) => client.cloudAccounts.disconnect({ provider: account.id }),
    stale,
    onSaved: () => {
      setConfirm(null);
      onChanged();
    },
  });
  const busy = connect.pending || disconnect.pending;
  return (
    <>
      <SettingsRow
        label={account.name}
        labelFor={token === null ? undefined : tokenId}
        description={
          account.connected ? (
            <Trans>Connected</Trans>
          ) : (
            <Trans>Computers, default model and apps</Trans>
          )
        }
        control={
          <div className="flex gap-2">
            {!account.connected && token === null ? (
              <Button variant="secondary" size="sm" onClick={() => setToken("")}>
                <Trans>Connect</Trans>
              </Button>
            ) : null}
            {account.inUse ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => setConfirm("disconnect")}
              >
                <Trans>Disconnect</Trans>
              </Button>
            ) : null}
          </div>
        }
      >
        {token !== null ? (
          <form
            className="mt-3 flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (account.replaces.length) setConfirm("replace");
              else connect.run(false);
            }}
          >
            <Input
              id={tokenId}
              aria-label={t`API token`}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={account.keyPlaceholder}
              required
              autoFocus
              disabled={busy}
              value={token}
              onChange={(event) => setToken(event.target.value)}
            />
            <Button type="submit" size="sm" disabled={busy || !token.trim()}>
              <Trans>Connect</Trans>
            </Button>
          </form>
        ) : null}
      </SettingsRow>
      {confirm === "replace" ? (
        <ConfirmDialog
          variant="default"
          title={
            account.replaces.length > 1 ? (
              <Trans>Replace the computer provider and default model?</Trans>
            ) : account.replaces[0] === "computers" ? (
              <Trans>Replace the computer provider?</Trans>
            ) : (
              <Trans>Replace the default model?</Trans>
            )
          }
          confirmLabel={<Trans>Replace</Trans>}
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={() => connect.run(true)}
        />
      ) : null}
      {confirm === "disconnect" ? (
        <ConfirmDialog
          title={<Trans>Disconnect {account.name}?</Trans>}
          description={
            <Trans>Computers, the default model and apps go back to the server's own.</Trans>
          }
          confirmLabel={<Trans>Disconnect</Trans>}
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={() => disconnect.run()}
        />
      ) : null}
    </>
  );
}
