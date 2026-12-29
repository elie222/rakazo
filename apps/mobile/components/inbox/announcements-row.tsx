import { useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { mobileTokens } from "../../lib/appearance/appearance";
import { native, useThemedStyles } from "../../lib/native/native";
import { queryClient, rpcQuery } from "../../lib/query/query";
import { NativeSymbol } from "../native/native-symbol";

export function AnnouncementsRow() {
  const { t } = useLingui();
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const feed = useQuery(rpcQuery("announcements/list"), queryClient);
  const canManage = feed.data?.canManage === true;
  const hasItems = (feed.data?.items.length ?? 0) > 0;
  if (!canManage && !hasItems) return null;
  const unread = (feed.data?.unreadCount ?? 0) > 0;
  return (
    <Pressable
      testID="inbox-announcements"
      accessibilityRole="button"
      accessibilityLabel={unread ? t`Announcements, unread` : t`Announcements`}
      onPress={() => router.push("/announcements")}
      style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
    >
      <NativeSymbol
        ios="megaphone"
        android="megaphone-outline"
        size={17}
        color={native.secondaryLabel}
      />
      <Text numberOfLines={1} style={[styles.title, unread && styles.unread]}>
        {t`Announcements`}
      </Text>
      {unread ? <View style={styles.dot} /> : null}
    </Pressable>
  );
}

const createStyles = () =>
  StyleSheet.create({
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingHorizontal: 16,
      paddingVertical: 10,
    },
    rowPressed: { opacity: 0.6 },
    title: { flex: 1, color: native.label, fontSize: 16 },
    unread: { fontWeight: "600" },
    dot: {
      width: 8,
      height: 8,
      borderRadius: 4,
      backgroundColor: mobileTokens().unread,
    },
  });
