import { useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { native, useThemedStyles } from "../../lib/native/native";
import { queryClient, rpcQuery, useSave } from "../../lib/query/query";
import { NativeSymbol } from "../native/native-symbol";

export function usePinnedPages(enabled: boolean) {
  const listRead = rpcQuery("pins/list");
  const query = useQuery({ ...listRead, enabled });
  return query.data ?? [];
}

export function PinnedPagesSection({ enabled }: { enabled: boolean }) {
  const { t } = useLingui();
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const listRead = rpcQuery("pins/list");
  const pins = usePinnedPages(enabled);
  const unpin = useSave({
    save: async (pageId: string, send) => {
      await send("pins/unpin", { pageId });
      queryClient.setQueryData(listRead.queryKey, (current) =>
        current?.filter((pin) => pin.pageId !== pageId),
      );
    },
    stale: [listRead.queryKey],
    onFailed: (cause) => Alert.alert(t`Pinned`, errorText(cause, t`Try again.`)),
  });

  if (!enabled || pins.length === 0) return null;

  return (
    <View style={styles.section} testID="inbox-pinned-pages">
      <Text style={styles.heading}>{t`Pinned`}</Text>
      {pins.map((pin) => (
        <Pressable
          key={pin.id}
          accessibilityRole="button"
          accessibilityLabel={pin.page.title}
          onPress={() => router.push({ pathname: "/page", params: { pageId: pin.pageId } })}
          onLongPress={() =>
            Alert.alert(pin.page.title, undefined, [
              { text: t`Unpin`, style: "destructive", onPress: () => unpin.run(pin.pageId) },
              { text: t`Cancel`, style: "cancel" },
            ])
          }
          style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
        >
          <NativeSymbol
            ios="doc.text"
            android="document-text-outline"
            size={17}
            color={native.secondaryLabel}
          />
          <Text numberOfLines={1} style={styles.title}>
            {pin.page.title}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

function createStyles() {
  return StyleSheet.create({
    section: {
      paddingHorizontal: 16,
      paddingTop: 4,
      paddingBottom: 8,
      gap: 2,
    },
    heading: {
      fontSize: 13,
      fontWeight: "600",
      color: native.secondaryLabel,
      paddingHorizontal: 8,
      paddingVertical: 4,
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderRadius: 10,
    },
    rowPressed: {
      backgroundColor: native.fillPressed,
    },
    title: {
      flex: 1,
      fontSize: 15,
      color: native.label,
    },
  });
}
