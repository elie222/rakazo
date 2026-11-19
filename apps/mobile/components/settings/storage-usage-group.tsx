import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { formatFileSize } from "@rakazo/core";
import { useRouter } from "expo-router";
import { StyleSheet, View } from "react-native";
import { native, useMobileTokens } from "../../lib/native/native";
import { accountRpcQuery } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { openFromSettingsSheet } from "../../lib/settings/settings-sheet";
import { SettingsGroup, SettingsRow } from "./settings-group";

/** What the person's files take of the server's per-person limit; absent where there is none. */
export function StorageUsageGroup() {
  const { t } = useLingui();
  const router = useRouter();
  const tokens = useMobileTokens();
  const { data } = useScreenQuery(accountRpcQuery("usage/storage"));
  if (!data?.limitBytes) return null;
  const used = formatFileSize(data.usedBytes);
  const limit = formatFileSize(data.limitBytes);
  const ratio = Math.min(1, data.usedBytes / data.limitBytes);
  return (
    <SettingsGroup>
      <SettingsRow
        key="storage"
        accessibilityRole="button"
        chevron="right"
        title={t`Storage`}
        value={t`${ph({ used })} of ${ph({ limit })} used`}
        onPress={() => openFromSettingsSheet(router, "/artifacts")}
      />
      <View
        key="storage-bar"
        accessible
        accessibilityRole="progressbar"
        accessibilityLabel={t`Storage`}
        accessibilityValue={{ min: 0, max: 100, now: Math.round(ratio * 100) }}
        style={styles.barRow}
      >
        <View style={styles.track}>
          <View
            style={[
              styles.fill,
              {
                width: `${ratio * 100}%`,
                backgroundColor: ratio >= 1 ? tokens.destructive : tokens.foreground,
              },
            ]}
          />
        </View>
      </View>
    </SettingsGroup>
  );
}

const styles = StyleSheet.create({
  barRow: { paddingHorizontal: 16, paddingVertical: 12 },
  track: { height: 6, borderRadius: 3, overflow: "hidden", backgroundColor: native.fill },
  fill: { height: 6, borderRadius: 3 },
});
