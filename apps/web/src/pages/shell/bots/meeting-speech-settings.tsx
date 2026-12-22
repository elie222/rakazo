import { Trans, useLingui } from "@lingui/react/macro";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { SettingsCard, SwitchRow } from "./bot-settings-sections";

export function MeetingSpeechSettings({ botId, canEdit }: { botId: string; canEdit: boolean }) {
  const { t } = useLingui();
  const ids = useId();
  const queryClient = useQueryClient();
  const queries = useSpaceQueries();
  const details = queries.bots.get.queryOptions({ input: { botId } });
  const speech = useQuery(details).data;
  const saveSpeech = useSave({
    save: async (
      patch: { speakInInternalMeetings?: boolean; speakInExternalMeetings?: boolean },
      rpc,
    ) => {
      await rpc.bots.update({ botId, ...patch });
      // Keep the acknowledged choice if the follow-up read fails.
      queryClient.setQueryData(details.queryKey, (current) =>
        current ? { ...current, ...patch } : current,
      );
    },
    stale: [details.queryKey],
    failed: t`Could not save meeting settings`,
  });
  return speech?.meetingVoiceAvailable ? (
    <SettingsCard>
      <p className="pt-2 text-body font-medium">
        <Trans>Allow this bot to speak</Trans>
      </p>
      <SwitchRow
        id={`${ids}-internal-speech`}
        label={<Trans>Internal meetings</Trans>}
        checked={speech.speakInInternalMeetings ?? false}
        disabled={!canEdit || saveSpeech.pending}
        onChange={(checked) => saveSpeech.run({ speakInInternalMeetings: checked })}
      />
      <SwitchRow
        id={`${ids}-external-speech`}
        label={<Trans>External meetings</Trans>}
        checked={speech.speakInExternalMeetings ?? false}
        disabled={!canEdit || saveSpeech.pending}
        onChange={(checked) => saveSpeech.run({ speakInExternalMeetings: checked })}
      />
      <p className="pb-2 text-body-sm text-muted-foreground">
        <Trans>
          Enable speech before the bot joins. Internal meetings invite only members of your
          organization. Pasted links count as external.
        </Trans>
      </p>
    </SettingsCard>
  ) : null;
}
