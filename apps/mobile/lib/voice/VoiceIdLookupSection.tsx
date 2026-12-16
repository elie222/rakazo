import { useLingui } from "@lingui/react/macro";
import type { VoiceInfo } from "@rakazo/contracts";
import { useRef, useState } from "react";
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
  const [open, setOpen] = useState(false);
  const [voiceIdInput, setVoiceIdInput] = useState("");
  const [checking, setChecking] = useState(false);
  const [found, setFound] = useState<VoiceInfo | null>(null);
  const requestRef = useRef(0);
  const busy = disabled || checking;

  async function lookupVoice() {
    const id = voiceIdInput.trim();
    if (!id || busy) return;
    const request = ++requestRef.current;
    onError(null);
    setFound(null);
    setChecking(true);
    try {
      const spaceId = target.scope === "space" ? target.spaceId : undefined;
      const voice = await queryClient.fetchQuery({
        ...rpcQuery("voice/lookupVoice", { provider, voiceId: id, scope: target.scope }, spaceId),
        staleTime: 0,
      });
      if (request === requestRef.current) setFound(voice);
    } catch (err) {
      if (request === requestRef.current) {
        onError(errorText(err, t`Could not find a voice with that ID`));
      }
    } finally {
      if (request === requestRef.current) setChecking(false);
    }
  }

  async function confirmVoice() {
    if (!found || busy) return;
    if (await onConfirm(found)) {
      setFound(null);
      setVoiceIdInput("");
      setOpen(false);
    }
  }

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
            onChangeText={(next) => {
              setVoiceIdInput(next);
              setFound(null);
            }}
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
