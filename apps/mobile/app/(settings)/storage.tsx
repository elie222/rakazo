import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { formatFileSize } from "@rakazo/core";
import { Alert, ScrollView, StyleSheet } from "react-native";
import { SettingsGroup, SettingsRow } from "../../components/settings/settings-group";
import { LoadFailure } from "../../components/ui/load-failure";
import { errorText } from "../../lib/api/user-error";
import { useSideInsets } from "../../lib/layout/side-insets";
import { accountRpcQuery, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";

/** Settings > Storage: what uses the space, and a confirmed delete for each file that can go. */
export default function StorageSettings() {
  const { t } = useLingui();
  const sideInsets = useSideInsets();
  const breakdownRead = rpcQuery("usage/storageBreakdown");
  const usageRead = accountRpcQuery("usage/storage");
  const { data, error, refetch } = useScreenQuery(breakdownRead);
  const usage = useScreenQuery(usageRead).data;
  const remove = useSave({
    save: async (file: { id: string }, send) => {
      await send("usage/removeStoredFile", { artifactId: file.id });
    },
    stale: [breakdownRead.queryKey, usageRead.queryKey],
    onFailed: (cause) =>
      Alert.alert(t`Could not delete this file`, errorText(cause, t`Try again.`)),
  });

  function confirmDelete(file: { id: string; name: string; versions: number }) {
    Alert.alert(
      t`Delete "${ph({ name: file.name })}"?`,
      file.versions > 1
        ? t`This deletes all ${ph({ count: file.versions })} versions. This can't be undone.`
        : t`This can't be undone.`,
      [
        { text: t`Cancel`, style: "cancel" },
        { text: t`Delete`, style: "destructive", onPress: () => remove.run(file) },
      ],
    );
  }

  const botName = (id: string | null) =>
    data?.bots.find((bot) => bot.botId === id)?.name ?? t`Deleted bot`;
  const used = usage?.limitBytes ? formatFileSize(usage.usedBytes) : null;
  const limit = usage?.limitBytes ? formatFileSize(usage.limitBytes) : null;

  return (
    <ScrollView
      style={sideInsets}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic"
    >
      {used && limit ? (
        <SettingsGroup>
          <SettingsRow
            key="total"
            title={t`Storage`}
            value={t`${ph({ used })} of ${ph({ limit })} used`}
          />
        </SettingsGroup>
      ) : null}
      {error && !data ? (
        <LoadFailure
          message={errorText(error, t`Could not load storage details.`)}
          onRetry={() => void refetch()}
        />
      ) : null}
      {data ? (
        <>
          <SettingsGroup
            label={t`By bot`}
            footer={t`Totals only. Delete files under Largest files.`}
          >
            {data.bots.map((bot) => (
              <SettingsRow
                key={bot.botId ?? "none"}
                title={bot.name ?? t`Deleted bot`}
                detail={t`${ph({ count: bot.files })} files`}
                value={formatFileSize(bot.bytes)}
              />
            ))}
            {data.homeBytes > 0 ? (
              <SettingsRow
                key="home"
                detail={t`Can't be deleted here`}
                title={t`Computer files and browser data`}
                value={formatFileSize(data.homeBytes)}
              />
            ) : null}
            {data.keptBytes > 0 ? (
              <SettingsRow
                key="kept"
                detail={t`Can't be deleted here`}
                title={t`Kept with chats`}
                value={formatFileSize(data.keptBytes)}
              />
            ) : null}
            {data.sharedBytes > 0 ? (
              <SettingsRow
                key="shared"
                detail={t`Can't be deleted here`}
                title={t`Shared files`}
                value={formatFileSize(data.sharedBytes)}
              />
            ) : null}
          </SettingsGroup>
          <SettingsGroup label={t`Largest files`}>
            {data.files.length === 0 ? (
              <SettingsRow
                key="none"
                title={
                  data.keptBytes + data.sharedBytes > 0 ? t`No files to delete.` : t`No files yet.`
                }
              />
            ) : (
              data.files.map((file) => (
                <SettingsRow
                  key={file.id}
                  accessibilityRole="button"
                  detail={botName(file.botId)}
                  dimmed={remove.pending}
                  disabled={remove.pending}
                  onPress={() => confirmDelete(file)}
                  title={file.name}
                  value={formatFileSize(file.bytes)}
                />
              ))
            )}
          </SettingsGroup>
        </>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 32, gap: 24 },
});
