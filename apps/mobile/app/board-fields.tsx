import { useLingui } from "@lingui/react/macro";
import { useRouter } from "expo-router";
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from "react-native";
import { SettingsGroup, SettingsRow } from "../components/settings/settings-group";
import { LoadFailure } from "../components/ui/load-failure";
import { errorText } from "../lib/api/user-error";
import { fieldTypeLabel } from "../lib/board/field-form";
import { useSideInsets } from "../lib/layout/side-insets";
import { native, useThemedStyles } from "../lib/native/native";
import { useScreenHeader } from "../lib/navigation/screen-header";
import { rpcQuery } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";

/** The board's fields, each opening its own screen, and the way to add one. */
export default function BoardFieldsScreen() {
  const { t } = useLingui();
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  const list = useScreenQuery(rpcQuery("tickets/list", {}));
  const fields = list.data?.fields;
  useScreenHeader({
    action: { label: t`Add field`, onPress: () => router.push("/board-field") },
  });

  if (!fields) {
    return (
      <View style={[styles.centered, sideInsets]}>
        {list.error ? (
          <LoadFailure
            message={errorText(list.error, t`Try again.`)}
            onRetry={() => void list.refetch()}
          />
        ) : (
          <ActivityIndicator color={native.secondaryLabel} />
        )}
      </View>
    );
  }
  return (
    <ScrollView
      style={[styles.screen, sideInsets]}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic"
    >
      {fields.length === 0 ? (
        <Text style={styles.message}>{t`No fields yet.`}</Text>
      ) : (
        <SettingsGroup>
          {fields.map((field) => (
            <SettingsRow
              key={field.id}
              accessibilityRole="button"
              chevron="right"
              title={field.name}
              detail={[fieldTypeLabel(field.type), field.required ? t`Required` : ""]
                .filter(Boolean)
                .join(" · ")}
              onPress={() =>
                router.push({ pathname: "/board-field", params: { fieldId: field.id } })
              }
            />
          ))}
        </SettingsGroup>
      )}
    </ScrollView>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    content: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 32 },
    centered: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 32,
      backgroundColor: native.groupedPage,
    },
    message: { color: native.secondaryLabel, fontSize: 17, textAlign: "center" },
  });
}
