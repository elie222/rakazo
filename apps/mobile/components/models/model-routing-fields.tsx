import { useLingui } from "@lingui/react/macro";
import { SettingsGroup, SettingsInputRow } from "../settings/settings-group";

export function ModelRoutingFields({
  needsProject,
  needsGateway,
  accountId,
  gatewayId,
  projectId,
  region,
  busy,
  onChangeAccountId,
  onChangeGatewayId,
  onChangeProjectId,
  onChangeRegion,
  onClearFeedback,
}: {
  needsProject: boolean;
  needsGateway: boolean;
  accountId: string;
  gatewayId: string;
  projectId: string;
  region: string;
  busy: boolean;
  onChangeAccountId: (value: string) => void;
  onChangeGatewayId: (value: string) => void;
  onChangeProjectId: (value: string) => void;
  onChangeRegion: (value: string) => void;
  onClearFeedback: () => void;
}) {
  const { t } = useLingui();
  const update = (setter: (value: string) => void) => (value: string) => {
    setter(value);
    onClearFeedback();
  };
  const primaryLabel = needsProject ? t`Project ID` : t`Account ID`;
  const secondaryLabel = needsProject ? t`Region` : t`Gateway ID`;
  return (
    <>
      <SettingsGroup label={primaryLabel}>
        <SettingsInputRow
          accessibilityLabel={primaryLabel}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          editable={!busy}
          onChangeText={update(needsProject ? onChangeProjectId : onChangeAccountId)}
          value={needsProject ? projectId : accountId}
        />
      </SettingsGroup>
      {needsGateway || needsProject ? (
        <SettingsGroup label={secondaryLabel}>
          <SettingsInputRow
            accessibilityLabel={secondaryLabel}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            editable={!busy}
            onChangeText={update(needsProject ? onChangeRegion : onChangeGatewayId)}
            value={needsProject ? region : gatewayId}
          />
        </SettingsGroup>
      ) : null}
    </>
  );
}
