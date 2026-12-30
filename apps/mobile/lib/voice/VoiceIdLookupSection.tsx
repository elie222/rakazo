import { useLingui } from "@lingui/react/macro";
import { useVoiceIdLookup } from "@rakazo/chat-ui/voice-settings";
import type { VoiceInfo } from "@rakazo/contracts";
import { Text, TextInput, View } from "react-native";
import { DisclosureRow } from "../../components/models/model-connection-fields";
import { NativeActionButton } from "../../components/native/native-action-button";
import { errorText } from "../api/user-error";
import { native, useThemedStyles } from "../native/native";
import { queryClient, rpcQuery } from "../query/query";
import type { SettingsTarget } from "../query/settings-target";
import { createVoiceStyles } from "./voice-settings-styles";

export function VoiceIdLookupSection({
  provider,
  target,
  disabled,
  onConfirm,
  onError,
}: {
  provider: string;
  target: SettingsTarget;
  disabled: boolean;
  onConfirm: (voice: VoiceInfo) => Promise<boolean>;
  onError: (message: string | null) => void;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createVoiceStyles);
  const {
    open,
    setOpen,
    voiceIdInput,
    changeVoiceId,
    checking,
    found,
    busy,
    lookupVoice,
    confirmVoice,
  } = useVoiceIdLookup({
    disabled,
    onConfirm,
    onError,
    errorMessage: (err) => errorText(err, t`Could not find a voice with that ID`),
    lookup: (id) =>
      queryClient.fetchQuery({
        ...rpcQuery(
          "voice/lookupVoice",
          { provider, voiceId: id, scope: target.scope },
          target.scope === "space" ? target.spaceId : undefined,
        ),
        staleTime: 0,
      }),
  });
  return (
    <>
      <DisclosureRow
        label={t`Or use a voice ID`}
        expanded={open}
        onPress={() => setOpen((current) => !current)}
      />
      {open ? (
        <>
          <TextInput
            accessibilityLabel={t`Voice ID`}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!busy}
            value={voiceIdInput}
            onChangeText={changeVoiceId}
            onSubmitEditing={() => void lookupVoice()}
            placeholder={t`Paste a voice ID`}
            placeholderTextColor={native.tertiaryLabel}
            style={styles.input}
          />
          <NativeActionButton
            disabled={busy || !voiceIdInput.trim()}
            label={checking ? t`Checking…` : t`Check`}
            onPress={() => void lookupVoice()}
          />
          {found ? (
            <View style={styles.groupRow}>
              <View style={styles.rowCopy}>
                <Text style={styles.cardTitle}>{found.label}</Text>
                {found.description ? <Text style={styles.note}>{found.description}</Text> : null}
              </View>
              <NativeActionButton
                disabled={busy}
                label={t`Use voice`}
                onPress={() => void confirmVoice()}
                prominence="primary"
              />
            </View>
          ) : null}
        </>
      ) : null}
    </>
  );
}
