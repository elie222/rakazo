import { useLingui } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import { botAllowsUserComputer, withBotUserComputer } from "@rakazo/contracts";
import { useRouter } from "expo-router";
import type { usePrimaryBotSettings } from "../../lib/bots/bot-setting";
import { SettingsGroup, SettingsRow, SettingsSwitch } from "../settings/settings-group";

export function BotPermissionsGroup({
  disabledBuiltinTools,
  onDisabledBuiltinToolsChange,
  dailyCheckIns,
  canBePrimary,
  assistant,
  showDailyCheckIns,
  onDailyCheckInsChange,
  crossSpaceCommunication,
  showCrossSpaceCommunication,
  onCrossSpaceCommunicationChange,
  fleetManagement,
  onFleetManagementChange,
  bot,
  disabled,
}: {
  disabledBuiltinTools: readonly string[];
  onDisabledBuiltinToolsChange: (next: string[]) => void;
  dailyCheckIns: boolean;
  canBePrimary?: boolean;
  assistant: ReturnType<typeof usePrimaryBotSettings>;
  showDailyCheckIns: boolean;
  onDailyCheckInsChange: (value: boolean) => void;
  crossSpaceCommunication: boolean;
  showCrossSpaceCommunication: boolean;
  onCrossSpaceCommunicationChange: (value: boolean) => void;
  fleetManagement: boolean;
  onFleetManagementChange: (value: boolean) => void;
  bot: Pick<Bot, "id" | "name" | "spaceId">;
  disabled: boolean;
}) {
  const { t } = useLingui();
  const router = useRouter();
  return (
    <SettingsGroup label={t`Permissions`}>
      <SettingsSwitch
        label={t`Use my computer`}
        value={botAllowsUserComputer(disabledBuiltinTools)}
        disabled={disabled}
        onChange={(value) =>
          onDisabledBuiltinToolsChange(withBotUserComputer(disabledBuiltinTools, value))
        }
      />
      {canBePrimary ? (
        <SettingsSwitch
          label={t`Primary bot`}
          value={assistant.primary.value}
          disabled={disabled || assistant.pending}
          onChange={assistant.primary.set}
        />
      ) : null}
      {assistant.primary.value ? (
        <SettingsSwitch
          label={t`Proactive suggestions`}
          value={assistant.proactive.value}
          disabled={disabled || assistant.pending}
          onChange={assistant.proactive.set}
        />
      ) : null}
      {showDailyCheckIns ? (
        <SettingsSwitch
          label={t`Daily check-ins on unfinished work`}
          value={dailyCheckIns}
          disabled={disabled}
          onChange={onDailyCheckInsChange}
        />
      ) : null}
      {showCrossSpaceCommunication ? (
        <SettingsSwitch
          label={t`Allow cross-space bot communication`}
          value={crossSpaceCommunication}
          disabled={disabled}
          onChange={onCrossSpaceCommunicationChange}
        />
      ) : null}
      <SettingsSwitch
        label={t`Manage other bots`}
        value={fleetManagement}
        disabled={disabled}
        onChange={onFleetManagementChange}
      />
      <SettingsRow
        accessibilityRole="button"
        chevron="right"
        onPress={() =>
          router.push({
            pathname: "/approvals",
            params: { spaceId: bot.spaceId, botId: bot.id, name: bot.name },
          })
        }
        title={t`Approval rules`}
      />
    </SettingsGroup>
  );
}
