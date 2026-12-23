import { useLingui } from "@lingui/react/macro";
import { useIsFocused, useRouter } from "expo-router";
import { ScrollView, StyleSheet } from "react-native";
import { BoardLoadState } from "../../components/board/board-load-state";
import { SettingsGroup, SettingsRow } from "../../components/settings/settings-group";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { fieldTypeLabel } from "../../lib/board/field-form";
import { useSideInsets } from "../../lib/layout/side-insets";
import { native, useThemedStyles } from "../../lib/native/native";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { refreshRpcQueries, rpcQuery } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";

/** The board's fields, each opening its own screen, and the way to add one. */
export default function BoardFieldsScreen() {
  const { t } = useLingui();
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  const list = useScreenQuery(rpcQuery("tickets/list", {}));
  useSpaceChanges("board", () => refreshRpcQueries("tickets/list"), useIsFocused());
  const fields = list.data?.fields;
  useScreenHeader({
    action: { label: t`Add field`, onPress: () => router.push("/board-field") },
  });

  if (!fields || fields.length === 0) {
    return (
      <BoardLoadState
        error={list.error}
        onRetry={() => void list.refetch()}
        message={fields ? t`No fields yet.` : undefined}
      />
    );
  }
  return (
    <ScrollView
      style={[styles.screen, sideInsets]}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic"
    >
      <SettingsGroup>
        {fields.map((field) => (
          <SettingsRow
            key={field.id}
            accessibilityRole="button"
            chevron="right"
            title={field.name}
            detail={[fieldTypeLabel(field.type), field.required ? t`Required` : ""]
              .filter(Boolean)
              .join(", ")}
            onPress={() => router.push({ pathname: "/board-field", params: { fieldId: field.id } })}
          />
        ))}
      </SettingsGroup>
    </ScrollView>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.groupedPage },
    content: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 32 },
  });
}
