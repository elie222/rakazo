import { useLingui } from "@lingui/react/macro";
import type { SidebarPin } from "@rakazo/contracts";
import { hasLab } from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import { native, useThemedStyles } from "../../lib/native/native";
import { queryClient, rpcQuery, useSave } from "../../lib/query/query";
import { NativeSymbol } from "../native/native-symbol";

export function usePinnedPages(enabled: boolean) {
  const meQuery = useQuery({ ...rpcQuery("me"), enabled }, queryClient);
  const includeCollections = hasLab(meQuery.data?.labs, "collections");
  const listRead = rpcQuery(
    "pins/list",
    includeCollections ? { includeCollections: true } : undefined,
  );
  const query = useQuery({ ...listRead, enabled }, queryClient);
  return (query.data ?? []).filter((pin) => includeCollections || !pin.collectionId);
}

function pinTitle(pin: SidebarPin): string {
  if (pin.page) return pin.page.title;
  if (pin.collection) return pin.collection.name;
  return "";
}

export function PinnedPagesSection({ enabled }: { enabled: boolean }) {
  const { t } = useLingui();
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const meQuery = useQuery({ ...rpcQuery("me"), enabled }, queryClient);
  const includeCollections = hasLab(meQuery.data?.labs, "collections");
  const listRead = rpcQuery(
    "pins/list",
    includeCollections ? { includeCollections: true } : undefined,
  );
  const pins = usePinnedPages(enabled);
  const unpin = useSave({
    save: async (pin: SidebarPin, send) => {
      if (pin.collectionId) {
        await send("pins/unpin", { collectionId: pin.collectionId });
      } else if (pin.pageId) {
        await send("pins/unpin", { pageId: pin.pageId });
      }
      queryClient.setQueryData(listRead.queryKey, (current) =>
        current?.filter((item) => item.id !== pin.id),
      );
    },
    stale: [listRead.queryKey],
    onFailed: (cause) => Alert.alert(t`Pinned`, errorText(cause, t`Try again.`)),
  });

  if (!enabled || pins.length === 0) return null;

  return (
    <View style={styles.section} testID="inbox-pinned-pages">
      <Text style={styles.heading}>{t`Pinned`}</Text>
      {pins.map((pin) => {
        const title = pinTitle(pin);
        return (
          <Pressable
            key={pin.id}
            accessibilityRole="button"
            accessibilityLabel={title}
            onPress={() => {
              if (pin.collectionId) {
                router.push({
                  pathname: "/collections",
                  params: { collectionId: pin.collectionId },
                });
              } else if (pin.pageId) {
                router.push({ pathname: "/page", params: { pageId: pin.pageId } });
              }
            }}
            onLongPress={() =>
              Alert.alert(title, undefined, [
                { text: t`Unpin`, style: "destructive", onPress: () => unpin.run(pin) },
                { text: t`Cancel`, style: "cancel" },
              ])
            }
            style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
          >
            <NativeSymbol
              ios={pin.collection ? "tablecells" : "doc.text"}
              android={pin.collection ? "grid-outline" : "document-text-outline"}
              size={17}
              color={native.secondaryLabel}
            />
            <Text numberOfLines={1} style={styles.title}>
              {title}
            </Text>
          </Pressable>
        );
      })}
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
