import { useLingui } from "@lingui/react/macro";
import { eraseComputerWarning } from "@rakazo/i18n/computer-usage";
import type { ReactElement } from "react";
import { useState } from "react";
import { Alert } from "react-native";
import { selectedSpaceId } from "../../lib/api/api";
import { errorText } from "../../lib/api/user-error";
import { COMPUTER_LIFECYCLE_TIMEOUT_MS } from "../../lib/computers/computer";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { SettingsRow } from "../settings/settings-group";

/** Deletes everything on the bot's computer. Offered only to someone the server lets erase it. */
export function useComputerEraseRows(botId: string | undefined): ReactElement[] {
  const { t, i18n } = useLingui();
  // The bot's own Space, the one selected when its settings opened, whatever is selected later.
  const [spaceId] = useState(() => selectedSpaceId() ?? undefined);
  const read = rpcQuery("computer/status", { botId: botId ?? "" }, spaceId);
  const { data } = useScreenQuery(read, { enabled: Boolean(botId) });
  const erase = useSave({
    target: spaceId ? { scope: "space", spaceId } : undefined,
    save: (input: { botId: string; expectedComputerId: string }, send) =>
      send("computer/erase", input, { timeoutMs: COMPUTER_LIFECYCLE_TIMEOUT_MS }),
    stale: ({ botId }) => [
      read.queryKey,
      rpcQuery("computer/homeVersions", { botId }, spaceId).queryKey,
    ],
    onSaved: () => Alert.alert(t`Computer erased`),
    onFailed: (error) => Alert.alert(t`Could not erase computer`, errorText(error)),
  });

  const computerId = data?.computerId;
  if (!botId || !data?.eraseBots || !computerId) return [];
  const warning = eraseComputerWarning(data.eraseBots, i18n.locale);

  return [
    <SettingsRow
      key="erase"
      accessibilityRole="button"
      accessibilityState={{ disabled: erase.pending }}
      disabled={erase.pending}
      dimmed={erase.pending}
      destructive
      title={erase.pending ? t`Erasing…` : t`Erase computer`}
      onPress={() =>
        Alert.alert(t`Erase computer?`, warning, [
          { text: t`Cancel`, style: "cancel" },
          {
            text: t`Erase`,
            style: "destructive",
            onPress: () => erase.run({ botId, expectedComputerId: computerId }),
          },
        ])
      }
    />,
  ];
}
