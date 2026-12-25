import { MenuView } from "@expo/ui/community/menu";
import { useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { AwakeHours } from "@rakazo/contracts";
import { computerRepairAction, computerRepairBlocked } from "@rakazo/contracts";
import { awakeChoices } from "@rakazo/i18n/computer-usage";
import type { ReactElement } from "react";
import { useEffect, useState } from "react";
import { Alert } from "react-native";
import { selectedSpaceId } from "../../lib/api/api";
import { errorText } from "../../lib/api/user-error";
import { computerUpdates } from "../../lib/computers/computer-updates";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { SettingsRow } from "../settings/settings-group";

/** Update a healthy computer that can rebuild in place, or repair one that is broken. */
export function useComputerMaintenanceRows(
  botId: string | undefined,
  canEdit: boolean,
): ReactElement[] {
  const { t } = useLingui();
  // The bot's own Space, the one selected when its settings opened, whatever is selected later.
  const [spaceId] = useState(() => selectedSpaceId() ?? undefined);
  const statusRead = rpcQuery("computer/status", { botId: botId ?? "" }, spaceId);
  const status = useScreenQuery(statusRead, { enabled: Boolean(botId), onForeground: false });
  const { refetch } = status;
  // A stale status could offer an action the computer can no longer take.
  const computer = status.error ? null : status.data;

  // A queued update or recovery reports progress here; its status changes with it.
  useEffect(
    () =>
      computerUpdates.subscribe(() => {
        if (botId) void refetch();
      }),
    [botId, refetch],
  );
  const repair = useSave({
    target: spaceId ? { scope: "space", spaceId } : undefined,
    save: async (
      { botId, action }: { botId: string; action: "reset" | "recover" | "update" },
      send,
    ) => {
      if (action === "reset") await send("computer/reset", { botId });
      // Progress is shown for the selected Space only; another Space's repair is sent on its own.
      else if (spaceId !== (selectedSpaceId() ?? undefined))
        await send(`computer/${action}`, { botId });
      else
        await computerUpdates.start(botId, action, (id, step) =>
          send(`computer/${step}`, { botId: id }),
        );
    },
    stale: [statusRead.queryKey],
  });
  const until = canEdit ? computer?.awakeUntil : undefined;
  useTimeout(
    () => {
      void refetch();
    },
    until && Date.parse(until) > Date.now() ? Date.parse(until) - Date.now() : null,
    until,
  );
  const change = useSave({
    target: spaceId ? { scope: "space", spaceId } : undefined,
    save: (
      { computerId, hours, botId }: { computerId: string; hours: AwakeHours; botId: string },
      send,
    ) => send("computer/keepAwake", { botId, computerId, hours }),
    stale: [statusRead.queryKey],
    onFailed: () => Alert.alert(t`Could not change automatic sleep`),
  });
  const error = repair.error ? errorText(repair.error, t`Could not update computer`) : null;

  // A status from an earlier visit is never repaired from: the computer may have recovered since.
  if (!status.isFetchedAfterMount) return [];
  if (!botId || !computer || computer.botId !== botId) return [];
  const computerId = computer.computerId;
  const choices = computerId && until !== undefined ? awakeChoices(until) : null;
  const awake =
    computerId && choices ? (
      <MenuView
        key="awake"
        actions={choices.options.map((option) => ({
          id: option.value,
          title: option.label,
          attributes: { disabled: change.pending },
        }))}
        onPressAction={({ nativeEvent }) => {
          const option = choices.options.find((o) => o.value === nativeEvent.event);
          if (option) change.run({ botId, computerId, hours: option.hours });
        }}
      >
        <SettingsRow
          title={choices.label}
          detail={choices.detail}
          value={choices.current}
          chevron="down"
          disabled={change.pending}
        />
      </MenuView>
    ) : null;
  if (computer.state !== "error") {
    const canOfferUpdate =
      canEdit &&
      computer.canUpdate &&
      !computer.runsOnUserMachine &&
      !computer.controlledByOther &&
      (computer.state === "running" ||
        computer.state === "suspended" ||
        computer.state === "stopped");
    if (!awake && !canOfferUpdate) return [];
    const busy = computerRepairBlocked(computer) || repair.pending || status.isFetching;
    return [
      ...(awake ? [awake] : []),
      ...(canOfferUpdate
        ? [
            <SettingsRow
              key="update"
              accessibilityRole="button"
              accessibilityState={{ disabled: busy }}
              disabled={busy}
              dimmed={busy}
              title={repair.pending ? t`Updating…` : t`Update computer`}
              onPress={() =>
                Alert.alert(
                  t`Update computer?`,
                  t`The computer saves its workspace and rebuilds with the configured image.`,
                  [
                    { text: t`Cancel`, style: "cancel" },
                    {
                      text: t`Update`,
                      onPress: () => {
                        if (botId && !busy) repair.run({ botId, action: "update" });
                      },
                    },
                  ],
                )
              }
            />,
            ...(error
              ? [<SettingsRow key="error" accessibilityRole="alert" destructive title={error} />]
              : []),
          ]
        : []),
    ];
  }
  // While the status is read again, it may no longer be broken.
  const busy = computerRepairBlocked(computer) || repair.pending || status.isFetching;
  const pending = repair.pending;

  const action = computerRepairAction(computer);

  function run() {
    if (botId && !busy) repair.run({ botId, action });
  }

  return [
    <SettingsRow
      key="repair"
      accessibilityRole="button"
      accessibilityState={{ disabled: busy }}
      disabled={busy}
      dimmed={busy}
      destructive
      title={pending ? t`Restoring…` : t`Restore last save`}
      onPress={() =>
        Alert.alert(
          t`Restore last save?`,
          t`The computer goes back to its last saved workspace. Unsaved work is lost.`,
          [
            { text: t`Cancel`, style: "cancel" },
            {
              text: t`Restore`,
              style: "destructive",
              onPress: run,
            },
          ],
        )
      }
    />,
    ...(error
      ? [<SettingsRow key="error" accessibilityRole="alert" destructive title={error} />]
      : []),
  ];
}
