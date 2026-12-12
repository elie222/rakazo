import { useLingui } from "@lingui/react/macro";
import type { VoiceStatus } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { Text } from "react-native";
import { currentApiBase } from "../../lib/api/api";
import { errorText } from "../../lib/api/user-error";
import { liveCallAudio } from "../../lib/calls/live-call-audio";
import {
  liveCallChoiceRevision,
  loadLiveCallChoice,
  saveLiveCallChoice,
} from "../../lib/calls/live-call-preference";
import { useThemedStyles } from "../../lib/native/native";
import { useSave } from "../../lib/query/query";
import type { SettingsTarget } from "../../lib/query/settings-target";
import { loadDeviceVoiceEnabled } from "../../lib/voice/device-voice";
import { createVoiceStyles } from "../../lib/voice/voice-settings-styles";
import { SettingsGroup, SettingsSwitch } from "./settings-group";

/** Device consent applies to the effective connection, including a Space's override. */
export function LiveCallSettings({
  status,
  target,
  deviceVoice,
}: {
  status: VoiceStatus | null;
  target: SettingsTarget;
  deviceVoice?: boolean;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createVoiceStyles);
  const apiBase = currentApiBase();
  const connection = status?.conversationKey;
  const supported = liveCallAudio() !== null;
  const [read, setRead] = useState<{
    apiBase: string;
    connection: string;
    choice: string | null;
    localOnly: boolean;
  } | null>(null);
  useFocusEffect(
    useCallback(() => {
      if (!supported || !connection || deviceVoice === true) return;
      let active = true;
      const revision = liveCallChoiceRevision();
      void bestEffort(
        "Read Live call preferences",
        Promise.all([loadLiveCallChoice(apiBase), loadDeviceVoiceEnabled()])
          .then(([choice, local]) => {
            if (!active || revision !== liveCallChoiceRevision()) return;
            setRead({ apiBase, connection, choice, localOnly: local });
          })
          .catch((error) => {
            if (active) setRead(null);
            throw error;
          }),
      );
      return () => {
        active = false;
      };
    }, [apiBase, connection, supported, deviceVoice]),
  );
  const save = useSave({
    target,
    save: async (enabled: boolean) => {
      await saveLiveCallChoice(apiBase, enabled && connection ? connection : null);
      return enabled;
    },
    onSaved: (enabled) =>
      setRead((current) =>
        current && current.apiBase === apiBase && current.connection === connection
          ? { ...current, choice: enabled ? current.connection : null }
          : current,
      ),
  });
  if (supported && status?.conversationModel && !connection)
    return <Text style={styles.note}>{t`Update your server to use Live calls in this app.`}</Text>;
  if (
    !supported ||
    !status?.conversationModel ||
    !connection ||
    deviceVoice === true ||
    !read ||
    read.apiBase !== apiBase ||
    read.connection !== connection ||
    read.localOnly
  )
    return null;
  return (
    <>
      <SettingsGroup
        footer={t`Your voice provider receives continuous microphone audio and delegated task results. The transcript is saved in the chat.`}
      >
        <SettingsSwitch
          label={t`Live calls on this device`}
          value={read.choice === connection}
          disabled={save.pending}
          onChange={(value) => save.run(value)}
        />
      </SettingsGroup>
      {save.error ? (
        <Text style={styles.error}>{errorText(save.error, t`Could not save that preference`)}</Text>
      ) : null}
    </>
  );
}
