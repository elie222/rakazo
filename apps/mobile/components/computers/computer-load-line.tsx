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
 * The running computer's CPU and memory use as two meters, or nothing while there is no reading.
 * It reads on focus and on the server's `computerLoad` signal; the heartbeat only says someone is
 * looking, so the server keeps measuring.
 */
export function ComputerLoadLine({ botId }: { botId: string }) {
  const { t } = useLingui();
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
  const { cpu, memPercent, used, total } = computerLoadParts(load);
  return (
    <View style={{ marginTop: 16, flexDirection: "row", gap: 16 }}>
      <LoadMeter label={t`CPU`} value={cpu} text={t`${ph({ cpu })}%`} />
      <LoadMeter label={t`RAM`} value={memPercent} text={t`${ph({ used })}/${ph({ total })} GB`} />
    </View>
  );
}

function LoadMeter({ label, value, text }: { label: string; value: number; text: string }) {
  const tokens = useMobileTokens();
  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: value, text }}
      style={{ flex: 1, minWidth: 0, gap: 6 }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ color: tokens.mutedForeground }}>{label}</Text>
        <Text
          numberOfLines={1}
          style={{ color: tokens.foreground, fontWeight: "500", fontVariant: ["tabular-nums"] }}
        >
          {text}
        </Text>
      </View>
      <View
        style={{ height: 4, borderRadius: 2, overflow: "hidden", backgroundColor: tokens.muted }}
      >
        <View
          style={{
            width: `${Math.min(100, Math.max(0, value))}%`,
            height: "100%",
            backgroundColor: tokens.primary,
          }}
        />
      </View>
    </View>
  );
}
