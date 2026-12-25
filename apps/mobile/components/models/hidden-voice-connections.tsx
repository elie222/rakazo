import { useLingui } from "@lingui/react/macro";
import type { hiddenVoiceConnections } from "@rakazo/contracts";
import { NativeActionButton } from "../native/native-action-button";

/** Lets a connection the provider list no longer shows still be removed. */
export function HiddenVoiceConnections({
  connections,
  disabled,
  onDisconnect,
}: {
  connections: ReturnType<typeof hiddenVoiceConnections>;
  disabled: boolean;
  onDisconnect: (provider: string) => void;
}) {
  const { t } = useLingui();
  return connections.map(({ id, name }) => (
    <NativeActionButton
      key={id}
      label={t`Disconnect ${name}`}
      prominence="quiet"
      disabled={disabled}
      onPress={() => onDisconnect(id)}
    />
  ));
}
