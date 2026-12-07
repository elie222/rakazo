import { useLingui } from "@lingui/react/macro";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Alert, ScrollView, Text, View } from "react-native";
import { ArchivedBotList } from "../../components/inbox/archived-bot-list";
import { NativeActionButton } from "../../components/native/native-action-button";
import { captureApiRequestContext, rpc } from "../../lib/api/api";
import { selectSpace } from "../../lib/api/api-server";
import type { MobileBot, MobileGroup } from "../../lib/api/mobile-types";
import { errorText } from "../../lib/api/user-error";
import {
  confirmDeleteBot,
  pendingBotDeletions,
  reconcileUncertainBotDeletions,
  spacesMayShareGroups,
  subscribeBotDeletion,
  uncertainBotDeletions,
} from "../../lib/bots/bot-lifecycle";
import {
  loadAllArchivedChats as loadArchivedChats,
  notifyArchivedChatsChanged,
  onArchivedChatsChanged,
} from "../../lib/inbox/archived/archived-chats";
import { useFloatingHeaderInset } from "../../lib/layout/floating-header";
import { useSideInsets } from "../../lib/layout/side-insets";
import { useMobileTokens } from "../../lib/native/native";
import { useConfirmationGuard } from "../../lib/native/use-confirmation-guard";
import { addToSearchInbox, searchInboxSession } from "../../lib/search/search-inbox";
import { openFromSettingsSheet } from "../../lib/settings/settings-sheet";

export default function ArchivedBots() {
  const sideInsets = useSideInsets();
  const { t } = useLingui();
  const router = useRouter();
  const beginDelete = useConfirmationGuard();
  const tokens = useMobileTokens();
  const headerInset = useFloatingHeaderInset();
  const listRequest = useRef<AbortController | null>(null);
  const focusGeneration = useRef(0);
  const focused = useRef(false);
  const [bots, setBots] = useState<MobileBot[] | null>(null);
  const [groups, setGroups] = useState<MobileGroup[]>([]);
  const [pending, setPending] = useState(false);
  const [deletePreview, setDeletePreview] = useState<{
    botId: string;
    spaceId: string | undefined;
  } | null>(null);
  const deletions = useSyncExternalStore(subscribeBotDeletion, pendingBotDeletions);
  const uncertainDeletions = useSyncExternalStore(subscribeBotDeletion, uncertainBotDeletions);
  // Each list's load error stays until that list loads; restoring or deleting doesn't clear it.
  const [loadErrors, setLoadErrors] = useState<{ bots?: string; groups?: string }>({});
  const error = loadErrors.bots ?? loadErrors.groups ?? null;
  const loadChats = useCallback(async () => {
    listRequest.current?.abort();
    const request = new AbortController();
    listRequest.current = request;
    if (uncertainBotDeletions()?.size) await reconcileUncertainBotDeletions(request.signal);
    if (request.signal.aborted) return;
    const loaded = await loadArchivedChats(request.signal);
    if (request.signal.aborted) return;
    listRequest.current = null;
    if (loaded.bots) setBots(loaded.bots);
    if (loaded.groups) setGroups(loaded.groups);
    const message = errorText(loaded.error, t`Could not load chats`);
    setLoadErrors({
      bots: loaded.bots ? undefined : message,
      groups: loaded.groups ? undefined : message,
    });
  }, [t]);
  useEffect(
    () =>
      onArchivedChatsChanged(() => {
        if (focused.current) void loadChats();
      }),
    [loadChats],
  );
  useFocusEffect(
    useCallback(() => {
      focused.current = true;
      void loadChats();
      return () => {
        focused.current = false;
        focusGeneration.current += 1;
        setPending(false);
        setDeletePreview(null);
        listRequest.current?.abort();
      };
    }, [loadChats]),
  );

  // Remove the row in the initiating visit and refresh both lists in any visible visit.
  function removed(generation: number, removeRow: () => void) {
    if (generation === focusGeneration.current) removeRow();
    notifyArchivedChatsChanged();
  }

  async function mutate(request: () => Promise<unknown>, removeRow: () => void, failure: string) {
    if (pending) return;
    setPending(true);
    const generation = focusGeneration.current;
    try {
      await request();
      removed(generation, removeRow);
    } catch (cause) {
      if (generation === focusGeneration.current) {
        Alert.alert(failure, errorText(cause, t`Try again.`));
      }
    } finally {
      if (generation === focusGeneration.current) setPending(false);
    }
  }

  async function requestOptions(spaceId: string | undefined) {
    const context = await captureApiRequestContext();
    return {
      skipSpaceAuthRecovery: true,
      requestContext: {
        ...context,
        headers: { ...context.headers, ...(spaceId ? { "x-rakazo-space-id": spaceId } : {}) },
      },
    };
  }

  async function inSpace(spaceId: string | undefined) {
    if (spaceId && !(await selectSpace(spaceId))) throw new Error(t`Could not switch spaces`);
  }

  function isDeleting(botId: string, pendingDeletions: ReturnType<typeof pendingBotDeletions>) {
    return deletePreview?.botId === botId || pendingDeletions?.has(botId) === true;
  }

  function restoreBlockers(
    pendingDeletions: ReturnType<typeof pendingBotDeletions>,
    uncertainDeletions: ReturnType<typeof uncertainBotDeletions>,
  ) {
    const deleting = new Map(uncertainDeletions);
    for (const [botId, target] of pendingDeletions ?? []) deleting.set(botId, target);
    if (deletePreview) deleting.set(deletePreview.botId, deletePreview);
    const blocked = new Set(deleting.keys());
    const incompleteSpaces = new Set<string | undefined>();
    if (deleting.size) {
      // Restoring a member can change whether its group is removed with the deleting bot.
      const archivedIds = bots && !loadErrors.bots ? new Set(bots.map(({ id }) => id)) : undefined;
      // Only the members of archived groups are available here. A deleting active bot may
      // also belong to an active group that contains archived bots.
      for (const [botId, { spaceId }] of deleting) {
        if (loadErrors.groups || !archivedIds?.has(botId)) incompleteSpaces.add(spaceId);
      }
      for (const { members } of groups) {
        if (!members.some(({ botId }) => deleting.has(botId))) continue;
        for (const { botId } of members) {
          if (!archivedIds || archivedIds.has(botId)) blocked.add(botId);
        }
      }
    }
    const incomplete = (spaceId: string | undefined) =>
      [...incompleteSpaces].some((space) => spacesMayShareGroups(spaceId, space));
    return {
      bot: (bot: MobileBot) => incomplete(bot.spaceId) || blocked.has(bot.id),
      group: (group: MobileGroup) =>
        incomplete(group.spaceId) || group.members.some(({ botId }) => blocked.has(botId)),
    };
  }

  function restoreGroup(group: MobileGroup) {
    if (restoreBlockers(pendingBotDeletions(), uncertainBotDeletions()).group(group)) return;
    void mutate(
      async () => {
        return rpc("groups/restore", { groupId: group.id }, await requestOptions(group.spaceId));
      },
      () => setGroups((current) => current.filter((item) => item.id !== group.id)),
      t`Could not update chat`,
    );
  }

  function withoutBot(botId: string) {
    return () => setBots((current) => current?.filter((item) => item.id !== botId) ?? null);
  }

  function restore(bot: MobileBot) {
    if (restoreBlockers(pendingBotDeletions(), uncertainBotDeletions()).bot(bot)) return;
    void mutate(
      async () => {
        await rpc("bots/restore", { botId: bot.id }, await requestOptions(bot.spaceId));
      },
      withoutBot(bot.id),
      t`Could not restore bot`,
    );
  }

  async function remove(bot: MobileBot) {
    if (pending) return;
    const confirmation = beginDelete();
    if (!confirmation) return;
    const generation = focusGeneration.current;
    const preview = { botId: bot.id, spaceId: bot.spaceId };
    setDeletePreview(preview);
    const closeConfirmation = () => {
      confirmation.finish();
      setDeletePreview((active) => (active === preview ? null : active));
    };
    let options: Awaited<ReturnType<typeof requestOptions>>;
    try {
      options = await requestOptions(bot.spaceId);
    } catch (cause) {
      if (confirmation.current())
        Alert.alert(t`Could not delete bot`, errorText(cause, t`Try again.`));
      closeConfirmation();
      return;
    }
    if (!confirmation.current()) {
      closeConfirmation();
      return;
    }
    void confirmDeleteBot(
      bot,
      () => removed(generation, withoutBot(bot.id)),
      confirmation.current,
      options.requestContext,
      closeConfirmation,
    );
  }

  async function open(bot: MobileBot) {
    if (pending || isDeleting(bot.id, pendingBotDeletions())) return;
    setPending(true);
    const generation = focusGeneration.current;
    const abandoned = () =>
      generation !== focusGeneration.current || isDeleting(bot.id, pendingBotDeletions());
    const askedIn = searchInboxSession();
    try {
      await inSpace(bot.spaceId);
      if (abandoned()) return;
      await rpc("threads/get", { botId: bot.id });
      // Left or dismissed while loading, even if back since: a later sheet must not close for it.
      if (abandoned()) return;
      addToSearchInbox({ kind: "bot", bot }, askedIn);
      // The thread is not a settings page, so it opens on the root stack once the sheet closes.
      openFromSettingsSheet(router, {
        pathname: "/thread",
        params: { botId: bot.id, name: bot.name, readOnly: "1" },
      });
    } catch (cause) {
      if (abandoned()) return;
      Alert.alert(t`Could not load bot`, errorText(cause, t`Try again.`), [
        { text: t`Cancel`, style: "cancel" },
        {
          text: t`Try again`,
          onPress: () => {
            if (generation === focusGeneration.current) void open(bot);
          },
        },
      ]);
    } finally {
      if (generation === focusGeneration.current) setPending(false);
    }
  }

  const failure = error ? (
    <>
      <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
        {error}
      </Text>
      <NativeActionButton label={t`Try again`} onPress={() => void loadChats()} fill={false} />
    </>
  ) : null;
  if (!bots?.length && !groups.length)
    return (
      <ScrollView
        style={[{ flex: 1, backgroundColor: tokens.background }, sideInsets]}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ padding: 24, gap: 12 }}
      >
        {failure ??
          (bots ? (
            <Text style={{ color: tokens.mutedForeground }}>{t`No archived chats`}</Text>
          ) : (
            <ActivityIndicator color={tokens.foreground} />
          ))}
      </ScrollView>
    );
  const blockedRestores = restoreBlockers(deletions, uncertainDeletions);
  return (
    <>
      {failure ? (
        <View style={{ paddingHorizontal: 24, paddingTop: headerInset + 24, gap: 12 }}>
          {failure}
        </View>
      ) : null}
      <ArchivedBotList
        bots={bots ?? []}
        groups={groups}
        pending={pending}
        isDeleting={(botId) => isDeleting(botId, deletions)}
        deleteConfirmationPending={deletePreview !== null}
        isBotRestoreBlocked={blockedRestores.bot}
        isGroupRestoreBlocked={blockedRestores.group}
        onOpen={(bot) => void open(bot)}
        onRestore={restore}
        onDelete={remove}
        onRestoreGroup={restoreGroup}
      />
    </>
  );
}
