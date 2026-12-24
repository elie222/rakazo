import { useLingui } from "@lingui/react/macro";
import type { Bot } from "@rakazo/contracts";
import { useBotSetting } from "../../lib/bots/bot-setting";
import { SettingsGroup, SettingsSwitch } from "../settings/settings-group";

export function useMeetingSpeechSettings(
  botId: string,
  bot: Bot | null,
  saveFailed: (failure: Error) => void,
) {
  const { t } = useLingui();
  const internalSpeech = useBotSetting(
    botId,
    "speakInInternalMeetings",
    bot?.speakInInternalMeetings ?? false,
    { onFailed: saveFailed },
  );
  const externalSpeech = useBotSetting(
    botId,
    "speakInExternalMeetings",
    bot?.speakInExternalMeetings ?? false,
    { onFailed: saveFailed },
  );
  return {
    pending: internalSpeech.pending || externalSpeech.pending,
    rows: bot?.meetingVoiceAvailable ? (
      <SettingsGroup
        label={t`Allow this bot to speak`}
        footer={t`Enable speech before the bot joins. Internal meetings invite only members of your organization. Pasted links count as external.`}
      >
        <SettingsSwitch
          label={t`Internal meetings`}
          value={internalSpeech.value}
          disabled={bot.canEdit === false}
          onChange={internalSpeech.set}
        />
        <SettingsSwitch
          label={t`External meetings`}
          value={externalSpeech.value}
          disabled={bot.canEdit === false}
          onChange={externalSpeech.set}
        />
      </SettingsGroup>
    ) : null,
  };
}
