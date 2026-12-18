import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { Routine } from "@rakazo/contracts";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { Alert, StyleSheet, View } from "react-native";
import { GlassIconButton } from "../components/native/glass-icon-button";
import { RoutineList } from "../components/routines/routine-list";
import { EmptyState } from "../components/ui/empty-state";
import { LoadFailure } from "../components/ui/load-failure";
import { LoadingIndicator } from "../components/ui/loading-indicator";
import { errorText } from "../lib/api/user-error";
import {
  composerDraftScope,
  readComposerDraft,
  writeComposerDraft,
} from "../lib/composer/composer-draft";
import { useSideInsets } from "../lib/layout/side-insets";
import { native, useThemedStyles } from "../lib/native/native";
import { iosAtLeast } from "../lib/native/native-controls";
import { accountRpcQuery, rpcQuery } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";
import { deviceTimeZone } from "../lib/routines/routine";
import {
  loadBotRoutines,
  removeBotRoutine,
  setRoutineActive,
  useBotRoutines,
} from "../lib/routines/routine-store";

export default function Routines() {
  const sideInsets = useSideInsets();
  const { t } = useLingui();
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const { botId = "", name } = useLocalSearchParams<{ botId?: string; name?: string }>();
  const { routines, error } = useBotRoutines(botId);
  const userId = useScreenQuery(accountRpcQuery("me"), { onForeground: false }).data?.userId;
  const bot = useScreenQuery(rpcQuery("bots/list"), { onForeground: false }).data?.find(
    (item) => item.id === botId,
  );
  const [deleting, setDeleting] = useState(false);

  async function remove(routine: Routine) {
    setDeleting(true);
    try {
      await removeBotRoutine(botId, routine.id);
    } catch (cause) {
      Alert.alert(t`Could not delete routine`, errorText(cause, t`Try again.`));
    } finally {
      setDeleting(false);
    }
  }

  function confirmDelete(routine: Routine) {
    if (deleting) return;
    Alert.alert(
      routine.name.trim() ? t`Delete "${ph({ name: routine.name })}"?` : t`Delete this routine?`,
      t`This permanently deletes the routine and its run history.`,
      [
        { text: t`Cancel`, style: "cancel" },
        { text: t`Delete`, style: "destructive", onPress: () => void remove(routine) },
      ],
    );
  }

  const create = () => {
    if (!userId || !bot) return;
    const scope = composerDraftScope(userId, botId, undefined, bot.threadId);
    if (scope && !readComposerDraft(scope)?.text.trim())
      writeComposerDraft(scope, t`Set up a routine to `, []);
    router.push({ pathname: "/thread", params: { botId, name: name ?? t`Bot` } });
  };
  const header = (
    <Stack.Screen
      options={
        iosAtLeast(26)
          ? {
              unstable_headerRightItems: () => [
                {
                  type: "button" as const,
                  label: t`New routine`,
                  icon: { type: "sfSymbol" as const, name: "plus" },
                  onPress: create,
                },
              ],
            }
          : {
              headerRight: () => (
                <GlassIconButton
                  accessibilityLabel={t`New routine`}
                  ios="plus"
                  android="add"
                  onPress={create}
                />
              ),
            }
      }
    />
  );

  if (routines?.length) {
    return (
      <>
        {header}
        <RoutineList
          routines={routines}
          timeZone={deviceTimeZone()}
          canDelete={!deleting}
          onOpen={(routine) =>
            router.push({
              pathname: "/routine",
              params: { botId, botName: name, routineId: routine.id, origin: "profile" },
            })
          }
          onToggle={(routine, active) =>
            setRoutineActive(botId, routine, active, (cause) =>
              Alert.alert(t`Could not update routine`, errorText(cause, t`Try again.`)),
            )
          }
          onDelete={confirmDelete}
        />
      </>
    );
  }
  return (
    <View style={[styles.empty, sideInsets]}>
      {header}
      {routines ? (
        <EmptyState
          message={t`Ask this Bot in chat to set up a routine.`}
          action={{
            label: t`New routine`,
            variant: "text",
            prominence: "secondary",
            onPress: create,
          }}
        />
      ) : error ? (
        <LoadFailure
          message={t`Could not load routines`}
          actionLabel={t`Try again`}
          centered
          onRetry={() => void loadBotRoutines(botId)}
        />
      ) : (
        <LoadingIndicator />
      )}
    </View>
  );
}

function createStyles() {
  return StyleSheet.create({
    empty: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 32,
      backgroundColor: native.groupedPage,
    },
  });
}
