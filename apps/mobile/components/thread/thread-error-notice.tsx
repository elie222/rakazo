import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { useDateLocale } from "../../lib/i18n/i18n";
import { native, useMobileTokens } from "../../lib/native/native";
import type { RunErrorRecoveryActionsProps } from "../cards/run-error-actions";
import { RunErrorRecoveryActions, RunErrorTextAction } from "../cards/run-error-actions";
import { NativeSymbol } from "../native/native-symbol";

/** A list item: its full height participates in scrolling above the composer. */
export function ThreadErrorNotice({
  error,
  summary,
  resetAt,
  onDetails,
  onDismiss,
  action,
  retry,
}: {
  error: string | null;
  summary: string | null;
  resetAt?: number;
  onDetails?: () => void;
  onDismiss?: () => void;
} & RunErrorRecoveryActionsProps) {
  const { t } = useLingui();
  const dateLocale = useDateLocale();
  const tokens = useMobileTokens();
  const { fontScale } = useWindowDimensions();
  if (!error && !summary) return null;
  const upcomingReset =
    resetAt && resetAt > Date.now()
      ? t`Resets ${ph({
          date: new Intl.DateTimeFormat(dateLocale, {
            month: "short",
            day: "numeric",
            timeZone: "UTC",
          }).format(resetAt),
        })}.`
      : null;
  const hasBody =
    (summary && error) ||
    upcomingReset ||
    action ||
    retry ||
    (summary && onDetails) ||
    (summary && onDismiss);
  return (
    <View
      accessibilityRole="alert"
      accessibilityLiveRegion="assertive"
      style={[styles.card, { backgroundColor: native.fill }]}
    >
      <View style={styles.header}>
        <View
          style={{
            width: 18 * fontScale,
            paddingTop: Math.max(0, (20 * fontScale - 15 * fontScale) / 2),
          }}
        >
          <NativeSymbol
            ios="exclamationmark.triangle.fill"
            android="warning"
            size={15 * fontScale}
            color={tokens.warning}
          />
        </View>
        <Text selectable style={[styles.headline, { color: tokens.foreground }]}>
          {summary ?? error}
        </Text>
      </View>
      {hasBody ? (
        <View style={[styles.body, { marginLeft: 18 * fontScale + 8 }]}>
          {summary && error ? (
            <Text
              numberOfLines={3}
              style={{ color: tokens.mutedForeground, fontSize: 14, lineHeight: 20 }}
            >
              {error}
            </Text>
          ) : null}
          {upcomingReset ? (
            <Text style={{ color: tokens.mutedForeground, fontSize: 14 }}>{upcomingReset}</Text>
          ) : null}
          <RunErrorRecoveryActions action={action} retry={retry} />
          {summary && onDetails ? (
            <RunErrorTextAction label={t`Details`} onPress={onDetails} />
          ) : summary && onDismiss ? (
            <RunErrorTextAction label={t`Dismiss`} onPress={onDismiss} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/** A failed fetch, kept above the composer and outside both message lists. */
export function ThreadFetchErrorNotice({
  error,
  showingSaved,
  retry,
}: {
  error: string | null;
  showingSaved: boolean;
  retry?: { onPress: () => void; busy: boolean } | null;
}) {
  const { t } = useLingui();
  if (!error) return null;
  return (
    <View style={{ paddingBottom: 24 }}>
      <ThreadErrorNotice
        summary={showingSaved ? error : null}
        error={showingSaved ? t`Showing the last loaded messages.` : error}
        retry={retry}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  // Fill only: cards in the thread read by tone, without an outline.
  card: { borderRadius: 18, padding: 16, marginTop: 12, gap: 6 },
  header: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  headline: { flex: 1, fontSize: 15, lineHeight: 20, fontWeight: "600" },
  body: { marginLeft: 26, gap: 12 },
});
