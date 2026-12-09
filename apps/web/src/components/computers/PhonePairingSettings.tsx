import { Trans, useLingui } from "@lingui/react/macro";
import type {
  DesktopPhoneAccessConfig,
  DesktopPhoneAccessMode,
  DesktopPhoneAccessState,
  PairedPhoneSession,
} from "@rakazo/contracts";
import { buildPhonePairingUrl, normalizeHttpsOrigin } from "@rakazo/contracts";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  FieldError,
  Input,
  ToggleGroup,
  ToggleGroupItem,
  toast,
  useCopyText,
} from "@rakazo/ui-web";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, QrCode as QrCodeIcon, Smartphone, Trash2 } from "lucide-react";
import { useState } from "react";
import {
  createPhonePairingCode,
  listPairedPhones,
  revokeAllPairedPhones,
  revokePairedPhone,
} from "../../lib/auth/phone-pairing";
import { desktopBridge } from "../../lib/platform/desktop";
import { useQueryUserId, useSave } from "../../lib/query/query";
import { Notice } from "../Notice";
import { QrCode } from "../QrCode";
import { SettingsGroup, SettingsRow } from "../settings/SettingsRows";

function phoneAccessQuery(userId: string | null) {
  const bridge = desktopBridge()?.phoneAccess;
  return queryOptions({
    queryKey: [`user:${userId ?? ""}`, "desktopPhoneAccess"],
    queryFn: (): Promise<DesktopPhoneAccessState | null> =>
      bridge ? bridge.state() : Promise.resolve(null),
    enabled: Boolean(bridge),
  });
}

function pairedPhonesQuery(userId: string | null, enabled: boolean) {
  return queryOptions({
    queryKey: [`user:${userId ?? ""}`, "pairedPhones"],
    queryFn: (): Promise<PairedPhoneSession[]> => listPairedPhones(),
    enabled,
  });
}

export function useDesktopPhoneAccess() {
  const userId = useQueryUserId();
  const query = phoneAccessQuery(userId);
  const read = useQuery(query);
  return {
    phoneAccess: read.data ?? null,
    queryKey: query.queryKey,
  };
}

export function PhonePairingSettings() {
  const { t } = useLingui();
  const queryClient = useQueryClient();
  const userId = useQueryUserId();
  const bridge = desktopBridge()?.phoneAccess;
  const accessQuery = phoneAccessQuery(userId);
  const accessRead = useQuery(accessQuery);
  const access = accessRead.data ?? null;

  const phonesQuery = pairedPhonesQuery(userId, access !== null);
  const phonesRead = useQuery(phonesQuery);
  const phones = phonesRead.data ?? [];

  const [selectedMode, setSelectedMode] = useState<DesktopPhoneAccessMode | null>(null);
  const [httpsDraft, setHttpsDraft] = useState<string | null>(null);
  const [httpsError, setHttpsError] = useState<string | null>(null);
  const [pairingDialog, setPairingDialog] = useState<{
    url: string;
    origin: string;
    isLan: boolean;
  } | null>(null);
  const [copiedLink, copyLink] = useCopyText();

  const effectiveMode: DesktopPhoneAccessMode = selectedMode ?? access?.mode ?? "off";
  const effectiveHttpsDraft = httpsDraft ?? access?.httpsOrigin ?? "";

  const updateAccess = useSave({
    save: async (config: DesktopPhoneAccessConfig) => {
      if (!bridge) return;
      await bridge.update(config);
      if (config.mode === "off") {
        await revokeAllPairedPhones();
      }
      setSelectedMode(null);
      setHttpsError(null);
    },
    stale: [accessQuery.queryKey, phonesQuery.queryKey],
    onSaved: () => {
      toast.success(t`Saved`);
    },
    onFailed: () => {
      setSelectedMode(null);
    },
    failed: t`Could not update phone access`,
  });

  const createCode = useSave({
    save: async () => {
      if (!access?.reachableOrigin) return;
      const { code } = await createPhonePairingCode();
      const url = buildPhonePairingUrl(access.reachableOrigin, code);
      if (!url) throw new Error(t`Could not create a pairing link`);
      setPairingDialog({
        url,
        origin: access.reachableOrigin,
        isLan: access.mode === "lan",
      });
    },
    failed: t`Could not create a pairing code`,
  });

  const revokePhone = useSave({
    save: (sessionId: string) => revokePairedPhone(sessionId),
    stale: [phonesQuery.queryKey],
    onSaved: () => {
      toast.success(t`Phone disconnected`);
    },
    failed: t`Could not disconnect phone`,
  });

  if (!bridge || !access) return null;

  const busy = updateAccess.pending || createCode.pending || revokePhone.pending;

  function onModeSelect(next: DesktopPhoneAccessMode) {
    setHttpsError(null);
    if (next === "https") {
      setSelectedMode("https");
      return;
    }
    setSelectedMode(next);
    if (next !== access?.mode) {
      updateAccess.run({ mode: next });
    }
  }

  function onSaveHttps() {
    const normalized = normalizeHttpsOrigin(effectiveHttpsDraft);
    if (!normalized) {
      setHttpsError(t`Enter an https:// address, such as https://mac.tail1234.ts.net`);
      return;
    }
    setHttpsError(null);
    updateAccess.run({ mode: "https", origin: normalized });
  }

  function onCopyLink() {
    if (!pairingDialog) return;
    void copyLink(pairingDialog.url);
  }

  function closePairingDialog() {
    setPairingDialog(null);
    void queryClient.invalidateQueries({ queryKey: phonesQuery.queryKey });
  }

  return (
    <>
      <SettingsGroup title={<Trans>Phone access</Trans>} data-testid="phone-pairing-settings">
        <SettingsRow
          label={<Trans>Allow phones to connect</Trans>}
          description={
            effectiveMode === "off" ? (
              <Trans>Only this computer can reach your local server.</Trans>
            ) : effectiveMode === "lan" ? (
              <Trans>Phones on the same Wi-Fi can connect over plain HTTP.</Trans>
            ) : (
              <Trans>
                Route an HTTPS address to 127.0.0.1:{access.localPort}, such as{" "}
                <code className="font-mono">tailscale serve --bg {access.localPort}</code>.
              </Trans>
            )
          }
          control={
            <ToggleGroup
              variant="segmented"
              size="sm"
              spacing={1}
              className="grid grid-cols-3"
              aria-label={t`Phone access mode`}
              value={[effectiveMode]}
              onValueChange={(values) => {
                const next = values[0] as DesktopPhoneAccessMode | undefined;
                if (next) onModeSelect(next);
              }}
            >
              <ToggleGroupItem value="off" disabled={busy}>
                <Trans>Off</Trans>
              </ToggleGroupItem>
              <ToggleGroupItem value="lan" disabled={busy}>
                <Trans>Same network</Trans>
              </ToggleGroupItem>
              <ToggleGroupItem value="https" disabled={busy}>
                <Trans>Away from home</Trans>
              </ToggleGroupItem>
            </ToggleGroup>
          }
        >
          {effectiveMode === "https" ? (
            <div className="mt-3 space-y-2">
              <div className="flex items-center gap-2">
                <Input
                  size="default"
                  type="url"
                  aria-label={t`HTTPS server address`}
                  placeholder="https://mac.tail1234.ts.net"
                  value={effectiveHttpsDraft}
                  disabled={busy}
                  onChange={(event) => {
                    setHttpsDraft(event.target.value);
                    setHttpsError(null);
                  }}
                />
                <Button variant="secondary" size="default" disabled={busy} onClick={onSaveHttps}>
                  <Trans>Save</Trans>
                </Button>
              </div>
              {httpsError ? <FieldError>{httpsError}</FieldError> : null}
            </div>
          ) : null}
        </SettingsRow>

        {access.mode === "lan" && !access.reachableOrigin ? (
          <div className="px-4 py-3">
            <Notice tone="warning">
              {access.lanOrigin ? (
                <div className="flex items-center justify-between gap-3">
                  <span>
                    <Trans>
                      Your computer joined a local network. Restart the local server to allow
                      phones.
                    </Trans>
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() => updateAccess.run({ mode: "lan" })}
                  >
                    <Trans>Restart server</Trans>
                  </Button>
                </div>
              ) : (
                <Trans>
                  No local network IP was found. Connect this computer to Wi-Fi or Ethernet.
                </Trans>
              )}
            </Notice>
          </div>
        ) : null}

        {access.mode !== "off" && access.reachableOrigin ? (
          <SettingsRow
            label={<Trans>Pair a phone</Trans>}
            description={access.reachableOrigin}
            control={
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => createCode.run(undefined)}
              >
                <QrCodeIcon data-icon="inline-start" />
                <Trans>Pair phone</Trans>
              </Button>
            }
          />
        ) : null}

        {phonesRead.isError ? (
          <div className="px-4 py-3">
            <Notice tone="warning">
              <div className="flex items-center justify-between gap-3">
                <span>
                  <Trans>Could not load paired phones.</Trans>
                </span>
                <Button variant="secondary" size="sm" onClick={() => void phonesRead.refetch()}>
                  <Trans>Retry</Trans>
                </Button>
              </div>
            </Notice>
          </div>
        ) : null}

        {phones.map((phone) => (
          <SettingsRow
            key={phone.sessionId}
            label={
              <span className="inline-flex items-center gap-2">
                <Smartphone className="size-4 text-muted-foreground" />
                <span>{phone.deviceName}</span>
              </span>
            }
            description={phone.ipAddress ? t`Connected from ${phone.ipAddress}` : t`Paired phone`}
            control={
              <Button
                variant="ghost"
                size="icon"
                className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                aria-label={t`Disconnect ${phone.deviceName}`}
                disabled={busy}
                onClick={() => revokePhone.run(phone.sessionId)}
              >
                <Trash2 />
              </Button>
            }
          />
        ))}
      </SettingsGroup>

      <Dialog
        open={pairingDialog !== null}
        onOpenChange={(open) => {
          if (!open) closePairingDialog();
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogTitle>
            <Trans>Pair a phone</Trans>
          </DialogTitle>
          <DialogDescription>
            {pairingDialog?.isLan ? (
              <Trans>
                Scan with your phone on the same Wi-Fi. This code works once and expires in 5
                minutes.
              </Trans>
            ) : (
              <Trans>
                Scan with your phone to connect over HTTPS. This code works once and expires in 5
                minutes.
              </Trans>
            )}
          </DialogDescription>
          {pairingDialog ? (
            <div className="flex flex-col items-center gap-4 pt-2">
              <QrCode value={pairingDialog.url} label={t`Phone pairing QR code`} size={180} />
              <p className="w-full truncate text-center font-mono text-body-sm text-muted-foreground">
                {pairingDialog.origin}
              </p>
              <div className="flex w-full justify-end gap-2">
                <Button variant="secondary" size="default" onClick={onCopyLink}>
                  <Copy data-icon="inline-start" />
                  {copiedLink ? <Trans>Copied</Trans> : <Trans>Copy link</Trans>}
                </Button>
                <Button variant="default" size="default" onClick={closePairingDialog}>
                  <Trans>Done</Trans>
                </Button>
              </div>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
