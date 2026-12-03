import { useLingui } from "@lingui/react/macro";
import { typeScale } from "@rakazo/ui-tokens";
import { Text, View } from "react-native";
import { useMobileTokens } from "../../lib/native/native";
import type { ContextMeterData } from "../../lib/thread/context-meter-data";
import { formatTokenCount } from "../../lib/thread/context-meter-data";

const DASH = "—";

/**
 * A thin full-width line directly above the message box, always shown in a bot chat: how full
 * the model's context is as a percent, a fill bar, and tokens used out of the window. A figure
 * the server cannot back reads as a dash rather than hiding the meter.
 */
export function ContextMeterStrip({ meter }: { meter: ContextMeterData }) {
  const tokens = useMobileTokens();
  const { t } = useLingui();
  const percent = meter.percent;
  const used = meter.usedTokens === null ? DASH : formatTokenCount(meter.usedTokens);
  const total = meter.contextWindow === null ? DASH : formatTokenCount(meter.contextWindow);
  const color =
    percent === null
      ? tokens.mutedForeground
      : percent >= 90
        ? tokens.destructive
        : percent >= 75
          ? tokens.warning
          : tokens.primary;
  const label =
    percent === null
      ? t`Context usage: ${used} of ${total} tokens`
      : t`Context ${percent}% used, ${used} of ${total} tokens`;
  return (
    <View
      testID="context-meter-strip"
      accessible
      accessibilityLabel={label}
      pointerEvents="none"
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        marginTop: 8,
        paddingHorizontal: 4,
        minHeight: 18,
      }}
    >
      <Text
        style={{
          color: tokens.mutedForeground,
          ...typeScale.footnote,
          fontWeight: "600",
          minWidth: 34,
        }}
      >
        {percent === null ? `${DASH}%` : `${percent}%`}
      </Text>
      <View
        style={{
          flex: 1,
          height: 5,
          borderRadius: 3,
          backgroundColor: tokens.muted,
          borderWidth: 1,
          borderColor: tokens.border,
          overflow: "hidden",
        }}
      >
        {percent !== null ? (
          <View
            style={{
              width: `${Math.max(percent, percent > 0 ? 2 : 0)}%`,
              height: "100%",
              backgroundColor: color,
            }}
          />
        ) : null}
      </View>
      <Text
        style={{
          color: tokens.mutedForeground,
          ...typeScale.footnote,
          fontVariant: ["tabular-nums"],
        }}
      >
        {used} / {total}
      </Text>
    </View>
  );
}
