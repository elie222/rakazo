import type { RoutineEmailSenders } from "@autobots/contracts";
import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { BotEmail } from "../bots/bot-email";
import { useBotEmailRows } from "../bots/bot-email";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";
import { MenuPicker } from "../ui/menu-picker";

/** The email trigger in the routine editor: the bot's address, who can start it, and removal. */
export function RoutineEmailTrigger({
  botId,
  botName,
  email,
  senders,
  onChange,
  onRemove,
}: {
  botId: string;
  botName: string;
  email: BotEmail;
  senders: RoutineEmailSenders;
  onChange: (senders: RoutineEmailSenders) => void;
  onRemove: () => void;
}) {
  const { t } = useLingui();
  const rows = useBotEmailRows({ botId, botName, email });
  const domain = email.address?.domain;

  return (
    <SettingsGroup label={t`When an email arrives`}>
      {rows}
      {domain && email.ownerDomain ? (
        <MenuPicker
          key="senders"
          label={t`Who can start it`}
          value={senders}
          choices={[
            { key: "owner", label: t`Only me` },
            { key: "domain", label: t`Anyone at @${ph({ domain: email.ownerDomain })}` },
          ]}
          onChange={(key) => onChange(key as RoutineEmailSenders)}
        />
      ) : null}
      <SettingsRow
        key="remove"
        accessibilityRole="button"
        destructive
        title={t`Remove email trigger`}
        onPress={onRemove}
      />
    </SettingsGroup>
  );
}
