import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useNow } from "@rakazo/chat-ui/hooks";
import { COMPUTER_LOAD_HEARTBEAT_MS, computerLoadParts } from "@rakazo/core";
import { useIsFocused } from "expo-router";
import { useEffect } from "react";
import { Text, View } from "react-native";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { useMobileTokens } from "../../lib/native/native";
import { useAppForeground } from "../../lib/platform/app-foreground";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";

/**
 * The running computer's CPU and memory use on one line, or nothing while there is no reading.
 * It reads on focus and on the server's `computerLoad` signal; the heartbeat only says someone is
 * looking, so the server keeps measuring.
 */
export function ComputerLoadLine({ botId }: { botId: string }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const watching = focused && foreground;
  const read = rpcQuery("computer/load", { botId });
  const { data: load, refetch } = useScreenQuery(read);
  useSpaceChanges("computerLoad", () => refetch({ cancelRefetch: false }), watching);
  const watch = useSave({
    save: (_: undefined, send) => send("computer/watchLoad", { botId }),
  });
  const beat = useNow(watching ? COMPUTER_LOAD_HEARTBEAT_MS : null);
  useEffect(() => {
    if (watching) watch.run(undefined);
  }, [beat, botId, watching]);
  if (!load) return null;
  const { cpu, used, total } = computerLoadParts(load);
  return (
    <View style={{ marginTop: 16, flexDirection: "row", flexWrap: "wrap", columnGap: 12 }}>
      <Text style={{ color: tokens.mutedForeground }}>{t`CPU ${ph({ cpu })}%`}</Text>
      <Text style={{ color: tokens.mutedForeground }}>
        {t`RAM ${ph({ used })}/${ph({ total })} GB`}
      </Text>
    </View>
  );
}
