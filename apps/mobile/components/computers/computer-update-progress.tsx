import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { ComputerUpdate } from "@rakazo/contracts";
import { COMPUTER_UPDATE_STAGES } from "@rakazo/contracts";
import { computerUpdateNeedsAttention, computerUpdateStages } from "@rakazo/core";
import { usePathname } from "expo-router";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  I18nManager,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLiveStream } from "../../lib/api/roster-signals";
import { computerUpdates } from "../../lib/computers/computer-updates";
import { useMobileTokens } from "../../lib/native/native";
import { GlassSurface } from "../native/glass-surface";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSymbol } from "../native/native-symbol";

const sheetPadding = 24;

export function ComputerUpdateProgress() {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const insets = useSafeAreaInsets();
  const { isRTL } = I18nManager;
  const pathname = usePathname();
  const { updates, openId } = useSyncExternalStore(
    computerUpdates.subscribe,
    computerUpdates.getSnapshot,
  );
  const [errorId, setErrorId] = useState<string | null>(null);
  const [recovering, setRecovering] = useState<string[]>([]);
  // The alert text is not announced when it appears, so each failure is announced here.
  const fail = (id: string) => {
    if (computerUpdates.getSnapshot().openId !== id) return;
    setErrorId(id);
    AccessibilityInfo.announceForAccessibility(t`Could not complete action`);
  };
  const authenticated = !["/sign-in"].includes(pathname);
  useEffect(() => (authenticated ? computerUpdates.watch() : undefined), [authenticated]);
  // Updates are read only when the live stream signals, so it stays open wherever this shows.
  useLiveStream(authenticated);
  const labels = [
    t`Getting ready`,
    t`Saving your workspace`,
    t`Recreating the computer`,
    t`Restoring your workspace`,
    t`Reconnecting`,
  ];
  const title = (update: ComputerUpdate) =>
    computerUpdateNeedsAttention(update)
      ? update.action === "recover"
        ? t`Recovery failed`
        : t`Update failed`
      : update.action === "recover"
        ? update.mode === "team"
          ? t`Recovering Team Computer`
          : t`Recovering ${ph({ name: update.name })}’s Computer`
        : update.mode === "team"
          ? t`Updating Team Computer`
          : t`Updating ${ph({ name: update.name })}’s Computer`;
  const selected = updates.find((item) => item.id === openId);
  if (!authenticated) return null;
  return (
    <>
      <View pointerEvents="box-none" style={[styles.pills, { top: insets.top + 8 }]}>
        {updates.map((update) => (
          <Pressable
            key={update.id}
            accessibilityRole="button"
            onPress={() => {
              setErrorId(null);
              computerUpdates.open(update.id);
            }}
          >
            <GlassSurface
              style={styles.pill}
              fallbackStyle={[
                styles.pillFallback,
                { backgroundColor: tokens.glassFill, borderColor: tokens.glassStroke },
              ]}
            >
              {!computerUpdateNeedsAttention(update) ? (
                <ActivityIndicator color={tokens.foreground} />
              ) : null}
              <View>
                <Text style={{ color: tokens.foreground }}>{title(update)}</Text>
                <Text style={[styles.secondary, { color: tokens.mutedForeground }]}>
                  {labels[COMPUTER_UPDATE_STAGES.indexOf(update.stage)]}
                </Text>
              </View>
            </GlassSurface>
          </Pressable>
        ))}
      </View>
      <Modal
        visible={Boolean(selected)}
        presentationStyle="pageSheet"
        animationType="slide"
        onRequestClose={() => computerUpdates.open(null)}
      >
        {selected ? (
          <View
            style={[
              styles.sheet,
              {
                backgroundColor: tokens.background,
                // Insets are physical, but the sheet's padding follows layout direction.
                paddingStart: sheetPadding + (isRTL ? insets.right : insets.left),
                paddingEnd: sheetPadding + (isRTL ? insets.left : insets.right),
              },
            ]}
          >
            <Text accessibilityRole="header" style={[styles.title, { color: tokens.foreground }]}>
              {title(selected)}
            </Text>
            {computerUpdateNeedsAttention(selected) ? (
              <Text style={{ color: tokens.mutedForeground }}>
                {selected.status === "interrupted"
                  ? t`Recovery is unavailable until the previous operation has stopped.`
                  : t`Recovery restores the last saved workspace. Unsaved work may be lost.`}
              </Text>
            ) : (
              computerUpdateStages(selected.action).map((stage, index) => {
                const current = computerUpdateStages(selected.action).indexOf(selected.stage);
                return (
                  <View key={stage} style={styles.step}>
                    {index === current ? (
                      <ActivityIndicator color={tokens.foreground} />
                    ) : (
                      <NativeSymbol
                        ios={index < current ? "checkmark.circle.fill" : "circle"}
                        android={index < current ? "checkmark-circle" : "ellipse-outline"}
                        size={20}
                        color={tokens.mutedForeground}
                      />
                    )}
                    <Text
                      accessibilityLiveRegion={index === current ? "polite" : "none"}
                      style={{
                        color: index === current ? tokens.foreground : tokens.mutedForeground,
                      }}
                    >
                      {labels[COMPUTER_UPDATE_STAGES.indexOf(stage)]}
                    </Text>
                  </View>
                );
              })
            )}
            {errorId === selected.id ? (
              <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
                {t`Could not complete action`}
              </Text>
            ) : null}
            {selected.status === "failed" ? (
              <NativeActionButton
                label={t`Restore last save`}
                busy={recovering.includes(selected.id)}
                onPress={() => {
                  setRecovering((ids) => [...ids, selected.id]);
                  setErrorId(null);
                  void computerUpdates
                    .start(selected.botId, "recover")
                    .catch(() => fail(selected.id))
                    .finally(() => setRecovering((ids) => ids.filter((id) => id !== selected.id)));
                }}
              />
            ) : null}
            <NativeActionButton
              label={selected.status === "failed" ? t`Dismiss` : t`Continue in Background`}
              prominence="secondary"
              fill
              onPress={() => {
                if (selected.status === "failed")
                  void computerUpdates.dismiss(selected.id).catch(() => fail(selected.id));
                else computerUpdates.open(null);
              }}
            />
          </View>
        ) : null}
      </Modal>
    </>
  );
}
const styles = StyleSheet.create({
  pills: { position: "absolute", left: 16, right: 16, zIndex: 100, alignItems: "center", gap: 8 },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 12,
    paddingHorizontal: 20,
  },
  pillFallback: { borderWidth: 1, borderRadius: 14, paddingHorizontal: 12 },
  secondary: { fontSize: 12, textAlign: "center", marginTop: 3 },
  sheet: { flex: 1, padding: sheetPadding, gap: 24 },
  title: { fontSize: 22, fontWeight: "600" },
  step: { flexDirection: "row", alignItems: "center", gap: 16 },
});
