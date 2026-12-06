import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { TextedCodesStatus } from "@rakazo/contracts";
import { hasLab, isIdentityConfirmationRequired } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import * as Clipboard from "expo-clipboard";
import { Alert } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { accountRpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";
import { SettingsGroup, SettingsRow, SettingsSwitch } from "../settings/settings-group";
import { useIdentityConfirmation } from "../vault/confirm-identity";

type Action =
  | { kind: "pair" }
  | { kind: "disconnect" }
  | { kind: "enable"; enabled: boolean }
  | { kind: "remove"; id: string };

/**
 * Settings → Vault → Texted codes (Labs): the person's relay, a device of theirs that reads the
 * codes texted to them and sends one in when a bot signing in for them asks for it.
 */
export function TextedCodesGroup() {
  const me = useScreenQuery(accountRpcQuery("me")).data;
  const on = hasLab(me?.labs, "texted_codes");
  const read = accountRpcQuery("textedCodes/get");
  const status = useScreenQuery(read, { enabled: on }).data;
  if (!on || !status) return null;
  return <TextedCodes status={status} queryKey={read.queryKey} />;
}

function TextedCodes({
  status,
  queryKey,
}: {
  status: TextedCodesStatus;
  queryKey: readonly unknown[];
}) {
  const { t } = useLingui();
  const { withIdentityConfirmation, identityDialog } = useIdentityConfirmation();

  // The string lives only in the native alerts that show it, never in this screen's state.
  const showPairing = (pairing: string) => {
    const title = t`Texted codes`;
    const hint = t`Paste this into your relay's pair command. It won't be shown again.`;
    Alert.alert(title, `${pairing}\n\n${hint}`, [
      {
        text: t`Copy`,
        onPress: () => {
          void bestEffort("copy pairing string", Clipboard.setStringAsync(pairing));
          // A copy stays only until the person says they pasted it.
          Alert.alert(title, `${hint}\n\n${t`Done clears what you copied from the clipboard.`}`, [
            {
              text: t`Done`,
              onPress: () => void bestEffort("clear pairing string", Clipboard.setStringAsync("")),
            },
          ]);
        },
      },
      { text: t`Done`, style: "cancel" },
    ]);
  };

  const action = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (input: Action, send): Promise<TextedCodesStatus | string> => {
      if (input.kind === "pair") {
        const { pairing } = await withIdentityConfirmation(() =>
          send("textedCodes/createPairing", {}),
        );
        return pairing;
      }
      if (input.kind === "disconnect") return send("textedCodes/disconnect", {});
      if (input.kind === "remove") return send("textedCodes/removeSender", { id: input.id });
      const { enabled } = input;
      return enabled
        ? withIdentityConfirmation(() => send("textedCodes/setEnabled", { enabled }))
        : send("textedCodes/setEnabled", { enabled });
    },
    stale: [queryKey],
    onSaved: (saved) => {
      if (typeof saved === "string") showPairing(saved);
    },
  });
  const busy = action.pending;
  // Dismissing the confirmation prompt is the person's choice, not a failure.
  const error =
    !action.error || isIdentityConfirmationRequired(action.error) ? null : errorText(action.error);
  const lastFill = status.lastFillAt
    ? new Date(status.lastFillAt).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : null;
  const state = !status.paired
    ? t`Not set up`
    : !status.connected
      ? t`Not connected`
      : t`Connected`;
  const disconnect = () =>
    Alert.alert(
      t`Disconnect your relay?`,
      t`Codes stop coming in from it, and the senders you allowed are forgotten.`,
      [
        { text: t`Cancel`, style: "cancel" },
        {
          text: t`Disconnect`,
          style: "destructive",
          onPress: () => action.run({ kind: "disconnect" }),
        },
      ],
    );

  return (
    <>
      <SettingsGroup label={t`Texted codes`} footer={error ?? undefined}>
        <SettingsRow
          key="state"
          title={state}
          value={status.paired && lastFill ? t`Last code ${ph({ lastFill })}` : undefined}
        />
        {status.paired ? (
          <SettingsSwitch
            key="enabled"
            label={t`Use texted codes`}
            value={status.enabled}
            disabled={busy}
            onChange={(enabled) => action.run({ kind: "enable", enabled })}
          />
        ) : null}
        <SettingsRow
          key="pair"
          accessibilityRole="button"
          tinted
          disabled={busy}
          title={status.paired ? t`Pair again` : t`Pair`}
          onPress={() => action.run({ kind: "pair" })}
        />
        {status.paired ? (
          <SettingsRow
            key="disconnect"
            accessibilityRole="button"
            destructive
            disabled={busy}
            title={t`Disconnect`}
            onPress={disconnect}
          />
        ) : null}
      </SettingsGroup>
      <SettingsGroup label={t`Allowed senders`}>
        {status.senders.map((sender) => (
          <SettingsRow
            key={sender.id}
            title={sender.sender}
            detail={sender.site}
            accessibilityRole="button"
            disabled={busy}
            onPress={() =>
              Alert.alert(
                t`Stop using texts from ${ph({ sender: sender.sender })} for ${ph({ site: sender.site })}?`,
                undefined,
                [
                  { text: t`Cancel`, style: "cancel" },
                  {
                    text: t`Remove`,
                    style: "destructive",
                    onPress: () => action.run({ kind: "remove", id: sender.id }),
                  },
                ],
              )
            }
          />
        ))}
      </SettingsGroup>
      {identityDialog}
    </>
  );
}
