import { useLingui } from "@lingui/react/macro";
import { botAllowsUserComputer, withBotUserComputer } from "@rakazo/contracts";
import { SettingsGroup, SettingsSwitch } from "../settings/settings-group";

export function BotPermissionsGroup({
  disabledBuiltinTools,
  onDisabledBuiltinToolsChange,
  dailyCheckIns,
  personal,
  showDailyCheckIns,
  onDailyCheckInsChange,
  crossSpaceCommunication,
  showCrossSpaceCommunication,
  onCrossSpaceCommunicationChange,
  fleetManagement,
  onFleetManagementChange,
  disabled,
}: {
  disabledBuiltinTools: readonly string[];
  onDisabledBuiltinToolsChange: (next: string[]) => void;
  dailyCheckIns: boolean;
  personal: boolean;
  showDailyCheckIns: boolean;
  onDailyCheckInsChange: (value: boolean) => void;
  crossSpaceCommunication: boolean;
  showCrossSpaceCommunication: boolean;
  onCrossSpaceCommunicationChange: (value: boolean) => void;
  fleetManagement: boolean;
  onFleetManagementChange: (value: boolean) => void;
  disabled: boolean;
}) {
  const { t } = useLingui();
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
      {showDailyCheckIns ? (
        <SettingsSwitch
          label={
            personal
              ? t`Check mail and calendar every 4 hours`
              : t`Daily check-ins on unfinished work`
          }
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
    </SettingsGroup>
  );
}
