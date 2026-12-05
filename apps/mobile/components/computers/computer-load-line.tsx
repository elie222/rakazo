import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useNow } from "@rakazo/chat-ui/hooks";
import { COMPUTER_LOAD_HEARTBEAT_MS, computerLoadParts } from "@rakazo/core";
import { typeScale } from "@rakazo/ui-tokens";
import { useIsFocused } from "expo-router";
import { useEffect, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { useMobileTokens } from "../../lib/native/native";
import { HEADER_TITLE_MAX_FONT_SCALE } from "../../lib/native/native-controls";
import { useAppForeground } from "../../lib/platform/app-foreground";
import {
  getCachedComputerLoadVisible,
  subscribeComputerLoad,
} from "../../lib/preferences/computer-load-preference";
import { rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";

function useComputerLoadVisible(): boolean {
  return useSyncExternalStore(subscribeComputerLoad, getCachedComputerLoadVisible, () => false);
}

/**
 * The running computer's CPU and memory use, or nothing while there is no reading (the server
 * answers none for a computer that is not running). It reads on focus and on the server's
 * `computerLoad` signal; the heartbeat only says someone is looking, so the server keeps measuring.
 */
function useComputerLoad(botId: string) {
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
  return load ? computerLoadParts(load) : undefined;
}

/** The load as two meters, on the computer screen. */
export function ComputerLoadLine({ botId }: { botId: string }) {
  if (!useComputerLoadVisible()) return null;
  return <ComputerLoadMeters botId={botId} />;
}

function ComputerLoadMeters({ botId }: { botId: string }) {
  const { t } = useLingui();
  const load = useComputerLoad(botId);
  if (!load) return null;
  const { cpu, memPercent, used, total } = load;
  return (
    <View style={{ marginTop: 16, flexDirection: "row", gap: 16 }}>
      <LoadMeter label={t`CPU`} value={cpu} text={t`${ph({ cpu })}%`} />
      <LoadMeter
        label={t`RAM`}
        value={memPercent}
        text={t`${ph({ used })} of ${ph({ total })} GB`}
      />
    </View>
  );
}

/** The load as one short line, under the bot's name in the chat header. */
export function ComputerLoadCaption({ botId }: { botId: string }) {
  if (!useComputerLoadVisible()) return null;
  return <ComputerLoadCaptionText botId={botId} />;
}

function ComputerLoadCaptionText({ botId }: { botId: string }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const load = useComputerLoad(botId);
  if (!load) return null;
  const { cpu, used, total } = load;
  const style = {
    ...typeScale.caption,
    flexShrink: 1,
    color: tokens.mutedForeground,
    fontVariant: ["tabular-nums" as const],
  };
  return (
    <View style={{ flexDirection: "row", gap: 8, minWidth: 0 }}>
      <Text numberOfLines={1} maxFontSizeMultiplier={HEADER_TITLE_MAX_FONT_SCALE} style={style}>
        {t`CPU ${ph({ cpu })}%`}
      </Text>
      <Text numberOfLines={1} maxFontSizeMultiplier={HEADER_TITLE_MAX_FONT_SCALE} style={style}>
        {t`RAM ${ph({ used })} of ${ph({ total })} GB`}
      </Text>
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
