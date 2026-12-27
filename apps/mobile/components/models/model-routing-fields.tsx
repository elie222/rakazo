import { useLingui } from "@lingui/react/macro";
import type { TextStyle } from "react-native";
import { Text, TextInput } from "react-native";

export function ModelRoutingFields({
  needsProject,
  needsGateway,
  accountId,
  gatewayId,
  projectId,
  region,
  busy,
  sectionTitleStyle,
  keyInputStyle,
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
  sectionTitleStyle: TextStyle;
  keyInputStyle: TextStyle;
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
  return (
    <>
      <Text style={sectionTitleStyle}>{needsProject ? t`Project ID` : t`Account ID`}</Text>
      <TextInput
        accessibilityLabel={needsProject ? t`Project ID` : t`Account ID`}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        editable={!busy}
        onChangeText={update(needsProject ? onChangeProjectId : onChangeAccountId)}
        style={keyInputStyle}
        value={needsProject ? projectId : accountId}
      />
      {needsGateway || needsProject ? (
        <>
          <Text style={sectionTitleStyle}>{needsProject ? t`Region` : t`Gateway ID`}</Text>
          <TextInput
            accessibilityLabel={needsProject ? t`Region` : t`Gateway ID`}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            editable={!busy}
            onChangeText={update(needsProject ? onChangeRegion : onChangeGatewayId)}
            style={keyInputStyle}
            value={needsProject ? region : gatewayId}
          />
        </>
      ) : null}
    </>
  );
}
