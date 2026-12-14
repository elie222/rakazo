import type { AutobotsDesktop, UserDeviceList } from "@autobots/contracts";
import { secureHttpOrigin } from "@autobots/contracts/network-host";
import { Button, toast } from "@autobots/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { listUserDevices, removeUserDevice } from "../../lib/auth/user-devices";
import { desktopBridge } from "../../lib/platform/desktop";
import { useQueryUserId, useSave } from "../../lib/query/query";
import { rpc } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";
import { Notice } from "../Notice";
import { SettingsGroup, SettingsRow, SettingsSwitchRow } from "../settings/SettingsRows";

type ThisComputer = { allowed: boolean; setAllowed: (allowed: boolean) => Promise<unknown> };

/** A remote server pairs this computer; the app-managed local stack runs bots on it directly. */
async function thisComputerAccess(
  desktop: AutobotsDesktop | undefined,
): Promise<ThisComputer | null> {
  const device = desktop?.device;
  const paired = await device?.state().catch(() => null);
  if (device && paired) return { allowed: paired.allowed, setAllowed: device.setAllowed };
  const computer = desktop?.computer;
  if (!computer?.managesHostChoice) return null;
  const me = await rpc.me();
  if (!me.canChooseHostComputer) return null;
  return {
    allowed: me.computerHost === "this-mac",
    setAllowed: (allowed) => (allowed ? computer.requestAccess() : computer.revokeAccess()),
  };
}

/**
 * A private-LAN HTTP page never becomes the paired computer. `select` drops that origin, so a
 * switch here would call `setAllowed` and do nothing.
 */
function plainHttpDesktop(desktop: AutobotsDesktop | undefined): boolean {
  if (!desktop?.device || typeof window === "undefined") return false;
  return secureHttpOrigin(window.location.origin) === null;
}

/** The computers and phones paired to this account; devices belong to the user, not to a Space. */
export function userDevicesQuery(userId: string | null) {
  return queryOptions({
    queryKey: [`user:${userId ?? ""}`, "userDevices"],
    queryFn: (): Promise<UserDeviceList> => listUserDevices(),
  });
}

function thisComputerQuery(userId: string | null) {
  const desktop = desktopBridge();
  return queryOptions({
    queryKey: [`user:${userId ?? ""}`, "thisComputer"],
    queryFn: () => thisComputerAccess(desktop),
    enabled: Boolean(desktop?.device || desktop?.computer?.managesHostChoice),
  });
}

/**
 * The switch that lets bots use this computer, or null where this window cannot offer it. A failed
 * read keeps the last known switch rather than hiding it.
 */
export function useThisComputer() {
  const userId = useQueryUserId();
  const query = thisComputerQuery(userId);
  const read = useQuery(query);
  return {
    thisComputer: read.data ?? null,
    // A window with no desktop app never asks, so only a read in flight counts as loading.
    thisComputerPending: read.isLoading,
    plainHttp: plainHttpDesktop(desktopBridge()),
    queryKey: query.queryKey,
  };
}

export function ComputerDeviceSettings() {
  const { t } = useLingui();
  const {
    thisComputer,
    thisComputerPending,
    plainHttp,
    queryKey: thisComputerKey,
  } = useThisComputer();
  const queryClient = useQueryClient();
  const userId = useQueryUserId();
  const devicesQuery = userDevicesQuery(userId);
  const devicesRead = useQuery(devicesQuery);
  const devices = devicesRead.data?.devices ?? [];
  const phones = devicesRead.data?.phones ?? [];
  const devicesFailed = !devicesRead.data && devicesRead.isError;

  // Neither change goes through the API: one is the desktop app's, the other a device route.
  const change = useSave({
    save: async ({ action }: { action: () => Promise<unknown>; failure: string }) => {
      await action();
    },
    stale: [devicesQuery.queryKey, thisComputerKey],
    // A failed removal or pairing may still have changed something, so both are read again.
    onFailed: (error, { failure }) => {
      toast.error(errorText(error, failure));
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: devicesQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: thisComputerKey }),
      ]);
    },
  });
  const pending = change.pending;

  return (
    <SettingsGroup title={<Trans>Your devices</Trans>} data-testid="computer-devices">
      {plainHttp ? (
        <p className="px-4 py-3 text-body-sm text-muted-foreground">
          <Trans>Plain HTTP does not pair this computer. Use HTTPS, or a loopback server.</Trans>
        </p>
      ) : thisComputer ? (
        <SettingsSwitchRow
          label={<Trans>Let bots use this computer</Trans>}
          data-testid="this-computer-toggle"
          checked={thisComputer.allowed}
          disabled={pending}
          onCheckedChange={(allowed) =>
            change.run({
              action: () => thisComputer.setAllowed(allowed),
              failure: t`Could not change`,
            })
          }
        />
      ) : null}
      {devicesFailed ? (
        <div className="px-4 py-3">
          <Notice tone="error">
            <Trans>Could not load</Trans>
            <Button
              variant="secondary"
              size="xs"
              className="ms-2"
              disabled={devicesRead.isFetching}
              onClick={() => void devicesRead.refetch()}
            >
              <Trans>Retry</Trans>
            </Button>
          </Notice>
        </div>
      ) : null}
      {/* Only once the list has answered, so loading never looks like having none. */}
      {devicesRead.isSuccess &&
      devices.length === 0 &&
      phones.length === 0 &&
      !thisComputerPending &&
      !thisComputer &&
      !plainHttp ? (
        <p className="px-4 py-3 text-body-sm text-muted-foreground">
          <Trans>Sign in to the desktop app on a computer to let your bots use it.</Trans>
        </p>
      ) : null}
      {devices.map((device) => (
        <SettingsRow
          key={device.deviceId}
          label={
            <p className="flex min-w-0 items-baseline gap-2">
              <span className="truncate">{device.name}</span>
              <span className="shrink-0 text-body-sm text-muted-foreground">
                {device.connected ? (
                  device.bound ? (
                    <Trans>Bound to bots</Trans>
                  ) : (
                    <Trans>Connected</Trans>
                  )
                ) : (
                  <Trans>Offline</Trans>
                )}
              </span>
            </p>
          }
          control={
            <Button
              variant="ghost"
              size="icon"
              aria-label={t`Remove ${device.name}`}
              disabled={pending}
              className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive active:bg-destructive/20 dark:hover:bg-destructive/20 dark:active:bg-destructive/30"
              onClick={() =>
                change.run({
                  action: () => removeUserDevice(device.deviceId),
                  failure: t`Could not remove`,
                })
              }
            >
              <Trash2 />
            </Button>
          }
        />
      ))}
      {phones.map((phone) => (
        <SettingsRow
          key={phone.deviceId}
          label={
            <p className="flex min-w-0 items-baseline gap-2">
              <span className="truncate">{phone.name}</span>
              <span className="shrink-0 text-body-sm text-muted-foreground">
                <Trans>Phone</Trans>
              </span>
            </p>
          }
          control={
            <Button
              variant="ghost"
              size="icon"
              aria-label={t`Remove ${phone.name}`}
              disabled={pending}
              className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive active:bg-destructive/20 dark:hover:bg-destructive/20 dark:active:bg-destructive/30"
              onClick={() =>
                change.run({
                  action: () => removeUserDevice(phone.deviceId),
                  failure: t`Could not remove`,
                })
              }
            >
              <Trash2 />
            </Button>
          }
        />
      ))}
    </SettingsGroup>
  );
}
