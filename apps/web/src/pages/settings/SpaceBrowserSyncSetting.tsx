import { Trans, useLingui } from "@lingui/react/macro";
import type { BrowserSyncConnectResult } from "@rakazo/contracts";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Check, Copy, Trash2 } from "lucide-react";
import { useState } from "react";
import { Notice } from "../../components/Notice";
import {
  SettingsGroup,
  SettingsRow,
  SettingsSwitchRow,
} from "../../components/settings/SettingsRows";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";

export function SpaceBrowserSyncSetting() {
  const { t } = useLingui();
  const read = useSpaceQueries().browserSync.status.queryOptions();
  const { data, error, isFetching, refetch } = useQuery(read);
  const [pairing, setPairing] = useState<BrowserSyncConnectResult | null>(null);
  const [confirmReconnect, setConfirmReconnect] = useState(false);
  const [copied, setCopied] = useState(false);

  const connect = useSave({
    stale: [read.queryKey],
    sensitive: true,
    save: (_: undefined, rpc) => rpc.browserSync.connect({}),
    onSaved: (result) => {
      setConfirmReconnect(false);
      setCopied(false);
      setPairing(result);
    },
    failed: t`Could not start Chrome session sync`,
  });
  const update = useSave({
    stale: [read.queryKey],
    save: (patch: { paused?: boolean }, rpc) => rpc.browserSync.update(patch),
    failed: t`Could not update Chrome session sync`,
  });
  const removeSite = useSave({
    stale: [read.queryKey],
    save: (siteKey: string, rpc) => rpc.browserSync.removeSite({ siteKey }),
    failed: t`Could not remove synced site`,
  });
  const disconnect = useSave({
    stale: [read.queryKey],
    save: (_: undefined, rpc) => rpc.browserSync.disconnect(),
    onSaved: () => setPairing(null),
    failed: t`Could not disconnect Chrome`,
  });

  if (data === undefined && error) {
    return (
      <SettingsGroup>
        <SettingsRow
          label={t`Chrome session sync`}
          control={
            <Button
              variant="secondary"
              size="sm"
              disabled={isFetching}
              onClick={() => void refetch()}
            >
              {t`Retry`}
            </Button>
          }
        >
          <Notice tone="error" className="mt-2">
            {errorText(error)}
          </Notice>
        </SettingsRow>
      </SettingsGroup>
    );
  }
  if (!data?.enabled) return null;

  const busy = connect.pending || update.pending || removeSite.pending || disconnect.pending;
  const conn = data.connection;

  async function copyCode(code: string) {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  const statusDescription = !conn
    ? ""
    : !conn.pairedAt
      ? t`Waiting for Chrome to pair`
      : conn.paused
        ? t`Paused`
        : data.sites.length === 1
          ? t`1 site synced`
          : t`${data.sites.length} sites synced`;

  return (
    <>
      <SettingsGroup title={t`Chrome session sync`} data-testid="space-browser-sync">
        {!conn ? (
          <SettingsRow
            label={t`Chrome extension`}
            description={t`Keep selected signed-in sites available on your personal computers while your laptop sleeps.`}
            control={
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => connect.run(undefined)}
              >
                <Trans>Connect Chrome</Trans>
              </Button>
            }
          />
        ) : (
          <>
            {conn.pairedAt && conn.ownedByCaller ? (
              <SettingsSwitchRow
                label={conn.name}
                description={statusDescription}
                checked={!conn.paused}
                disabled={busy}
                onCheckedChange={(active) => update.run({ paused: !active })}
              />
            ) : (
              <SettingsRow
                label={conn.name}
                description={
                  !conn.ownedByCaller
                    ? t`Connected by another owner`
                    : t`Waiting for Chrome to pair. Paste the connection code in the Chrome extension.`
                }
              />
            )}
            {data.sites.length > 0 ? (
              <SettingsRow
                label={t`Synced sessions`}
                description={t`Choose which sites to sync from the Chrome extension.`}
              >
                <ul className="mt-2 divide-y divide-border rounded-lg border border-border">
                  {data.sites.map((site) => (
                    <li
                      key={site.siteKey}
                      className="flex items-center justify-between gap-3 px-3 py-2 text-body-sm"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium">{site.siteKey}</div>
                        <div className="text-muted-foreground">
                          <Trans>
                            {site.cookieCount} cookies, {site.storageCount} items
                          </Trans>
                        </div>
                      </div>
                      {conn.ownedByCaller ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={t`Remove ${site.siteKey}`}
                          disabled={busy}
                          onClick={() => removeSite.run(site.siteKey)}
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </SettingsRow>
            ) : null}
            <SettingsRow
              label={t`Connection`}
              control={
                <div className="flex items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() => setConfirmReconnect(true)}
                  >
                    <Trans>Reconnect</Trans>
                  </Button>
                  <Button
                    variant="destructive-secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() => disconnect.run(undefined)}
                  >
                    <Trans>Disconnect</Trans>
                  </Button>
                </div>
              }
            />
          </>
        )}
      </SettingsGroup>

      <AlertDialog open={confirmReconnect} onOpenChange={setConfirmReconnect}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <Trans>Replace Chrome connection?</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <Trans>
                Creating a new connection code immediately revokes the current Chrome token and
                deletes all synced sessions.
              </Trans>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>
              <Trans>Cancel</Trans>
            </AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={() => connect.run(undefined)}>
              <Trans>Replace connection</Trans>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={Boolean(pairing)} onOpenChange={(open) => !open && setPairing(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              <Trans>Connect Chrome extension</Trans>
            </DialogTitle>
            <DialogDescription>
              <Trans>
                Paste this secret code in the Rakazo Browser Sync extension in Chrome. Nothing is
                uploaded until you choose sites in Chrome. Synced sessions are available only on
                your personal Rakazo computers.
              </Trans>
            </DialogDescription>
          </DialogHeader>
          {pairing ? (
            <div className="space-y-3">
              <div className="break-all rounded-lg border border-border bg-muted/50 p-3 font-mono text-body-sm select-all">
                {pairing.connectionCode}
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void copyCode(pairing.connectionCode)}
              >
                {copied ? (
                  <>
                    <Check data-icon="inline-start" />
                    <Trans>Copied</Trans>
                  </>
                ) : (
                  <>
                    <Copy data-icon="inline-start" />
                    <Trans>Copy code</Trans>
                  </>
                )}
              </Button>
            </div>
          ) : null}
          <DialogFooter>
            <Button onClick={() => setPairing(null)}>
              <Trans>Done</Trans>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
