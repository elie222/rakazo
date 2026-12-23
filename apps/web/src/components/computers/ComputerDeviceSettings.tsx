import { Trans, useLingui } from "@lingui/react/macro";
import type { RakazoDesktop, UserDeviceList } from "@rakazo/contracts";
import { secureHttpOrigin } from "@rakazo/contracts/network-host";
import { Button, toast } from "@rakazo/ui-web";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useEffect } from "react";
import { listUserDevices, removeUserDevice } from "../../lib/auth/user-devices";
import { desktopBridge } from "../../lib/platform/desktop";
import { useQueryUserId, useSave } from "../../lib/query/query";
import { rpc } from "../../lib/query/rpc";
import { errorText } from "../../lib/query/user-error";
import { Notice } from "../Notice";
import { SettingsGroup, SettingsRow, SettingsSwitchRow } from "../settings/SettingsRows";

type ThisComputer = { allowed: boolean; setAllowed: (allowed: boolean) => Promise<unknown> };

/** Only the explicit host chooser can enable direct execution. Settings can still revoke it. */
async function thisComputerAccess(
  desktop: RakazoDesktop | undefined,
): Promise<ThisComputer | null> {
  const device = desktop?.device;
  const paired = await device?.state().catch(() => null);
  if (device && paired) return { allowed: paired.allowed, setAllowed: device.setAllowed };
  const computer = desktop?.computer;
  if (!computer?.managesHostChoice) return null;
  const me = await rpc.me();
  if (!me.canChooseHostComputer || me.computerHost !== "this-mac") return null;
  return { allowed: true, setAllowed: () => computer.revokeAccess() };
}

/**
 * A private-LAN HTTP page never becomes the paired computer. `select` drops that origin, so a
 * switch here would call `setAllowed` and do nothing.
 */
function plainHttpDesktop(desktop: RakazoDesktop | undefined): boolean {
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

export function thisComputerQuery(userId: string | null) {
  const desktop = desktopBridge();
  return queryOptions({
    queryKey: [`user:${userId ?? ""}`, "thisComputer"],
    queryFn: () => thisComputerAccess(desktop),
    enabled: Boolean(desktop?.device || desktop?.computer?.managesHostChoice),
  });
}

/** MCP servers approved on this computer. They stay on it, so only its own desktop app lists them. */
function localMcpServersQuery(userId: string | null) {
  const device = desktopBridge()?.device;
  return queryOptions({
    queryKey: [`user:${userId ?? ""}`, "localMcpServers"],
    queryFn: async () => (await device?.localMcpServers?.()) ?? [],
    enabled: Boolean(device?.localMcpServers),
  });
}

/** Read again when the desktop app says one was approved or removed, as when a bot connects one. */
function useLocalMcpServers() {
  const userId = useQueryUserId();
  const queryClient = useQueryClient();
  useEffect(
    () =>
      desktopBridge()?.device?.onLocalMcpChange?.(
        () =>
          void queryClient.invalidateQueries({ queryKey: localMcpServersQuery(userId).queryKey }),
      ),
    [queryClient, userId],
  );
  return useQuery(localMcpServersQuery(userId)).data ?? [];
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

export function useDeviceChange() {
  const access = useThisComputer();
  const thisComputerKey = access.queryKey;
  const queryClient = useQueryClient();
  const userId = useQueryUserId();
  const devicesQuery = userDevicesQuery(userId);
  // Neither change goes through the API: one is the desktop app's, the other a device route.
  const change = useSave({
    save: async ({ action }: { action: () => Promise<unknown>; failure: string }) => {
      await action();
    },
    stale: [devicesQuery.queryKey, thisComputerKey, localMcpServersQuery(userId).queryKey],
    // A failed removal or pairing may still have changed something, so both are read again.
    onFailed: (error, { failure }) => {
      toast.error(errorText(error, failure));
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: devicesQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: thisComputerKey }),
      ]);
    },
  });
  return { ...access, change, devicesQuery };
}

export function ComputerAccessRow({
  label,
  access,
}: {
  label?: React.ReactNode;
  access: ReturnType<typeof useDeviceChange>;
}) {
  const { t } = useLingui();
  const { thisComputer, plainHttp, change } = access;
  return plainHttp ? (
    <p className="px-4 py-3 text-body-sm text-muted-foreground">
      <Trans>Plain HTTP does not pair this computer. Use HTTPS, or a loopback server.</Trans>
    </p>
  ) : thisComputer ? (
    <SettingsSwitchRow
      label={label ?? <Trans>Let bots use this computer</Trans>}
      data-testid="this-computer-toggle"
      checked={thisComputer.allowed}
      disabled={change.pending}
      onCheckedChange={(allowed) =>
        change.run({
          action: () => thisComputer.setAllowed(allowed),
          failure: t`Could not change`,
        })
      }
    />
  ) : null;
}

export function ComputerDeviceSettings() {
  const { t } = useLingui();
  const access = useDeviceChange();
  const { thisComputer, thisComputerPending, plainHttp, devicesQuery, change } = access;
  const devicesRead = useQuery(devicesQuery);
  const localMcpServers = useLocalMcpServers();
  const devices = devicesRead.data?.devices ?? [];
  const phones = devicesRead.data?.phones ?? [];
  const devicesFailed = !devicesRead.data && devicesRead.isError;

  const pending = change.pending;

  return (
    <SettingsGroup title={<Trans>Your devices</Trans>} data-testid="computer-devices">
      <ComputerAccessRow access={access} />
      {localMcpServers.map((server) => (
        <SettingsRow
          key={server.id}
          label={
            <p className="flex min-w-0 items-baseline gap-2">
              <span className="truncate">{server.name}</span>
              <span className="shrink-0 text-body-sm text-muted-foreground">
                <Trans>MCP server on this computer</Trans>
              </span>
            </p>
          }
          control={
            <Button
              variant="destructive-ghost"
              size="icon"
              aria-label={t`Remove ${server.name}`}
              disabled={pending}
              onClick={() =>
                change.run({
                  action: async () => desktopBridge()?.device?.removeLocalMcpServer?.(server.id),
                  failure: t`Could not remove`,
                })
              }
            >
              <Trash2 />
            </Button>
          }
        />
      ))}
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
              variant="destructive-ghost"
              size="icon"
              aria-label={t`Remove ${device.name}`}
              disabled={pending}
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
              variant="destructive-ghost"
              size="icon"
              aria-label={t`Remove ${phone.name}`}
              disabled={pending}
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
