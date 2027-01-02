import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { PageIcon } from "@rakazo/chat-ui/native";
import type { PageSummary } from "@rakazo/contracts";
import { PAGE_TITLE_MAX_LENGTH } from "@rakazo/contracts";
import { pageSharingLabel } from "@rakazo/i18n/page-review";
import * as Clipboard from "expo-clipboard";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, Alert, ScrollView, StyleSheet, Text, View } from "react-native";
import { useTextEditDialog } from "../components/bots/profile-edit-dialog";
import { SettingsGroup, SettingsRow } from "../components/settings/settings-group";
import { ErrorText } from "../components/ui/error-text";
import { LongPressMenu } from "../components/ui/long-press-menu";
import { rpc } from "../lib/api/api";
import { errorText } from "../lib/api/user-error";
import { formatActivityRelativeTime } from "../lib/inbox/activity";
import { useSideInsets } from "../lib/layout/side-insets";
import { presentMessageActionSheet } from "../lib/messages/message-action-sheet";
import { useMobileTokens, useResolvedAppearance } from "../lib/native/native";
import { PageLoadFailure } from "../lib/pages/page-load-failure";
import {
  getLatestPage,
  readPageVersions,
  removePage,
  renamePage,
  restorePageVersion,
} from "../lib/pages/pages";
import { usePagedPages } from "../lib/pages/use-paged-pages";

/** The bot's pages, pinned first and then most recently updated. */
export default function PagesScreen() {
  const sideInsets = useSideInsets();
  const { botId, groupId } = useLocalSearchParams<{ botId?: string; groupId?: string }>();
  const router = useRouter();
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const colorScheme = useResolvedAppearance();
  const { listed, showMore, refresh } = usePagedPages({ botId, groupId });
  const [problem, setProblem] = useState<string | null>(null);
  const rename = useTextEditDialog(t`Rename`, PAGE_TITLE_MAX_LENGTH);

  if (listed.status !== "ready") {
    return (
      <View style={styles.center}>
        {listed.status === "loading" ? (
          <ActivityIndicator color={tokens.mutedForeground} />
        ) : (
          <PageLoadFailure
            error={listed.error}
            fallback={t`Could not load pages.`}
            onRetry={refresh}
          />
        )}
      </View>
    );
  }
  if (listed.items.length === 0) {
    return (
      <View style={styles.center}>
        <Text style={[styles.message, { color: tokens.mutedForeground }]}>
          {groupId
            ? t`Pages this group builds for you appear here.`
            : t`Pages this bot builds for you appear here.`}
        </Text>
      </View>
    );
  }
  const open = (page: PageSummary) =>
    router.push({ pathname: "/page", params: { pageId: page.id } });
  // A failed change may still have been made with only its answer lost: the list is read again.
  const failed = (message: string) => () => {
    setProblem(message);
    refresh();
  };
  const confirmRestore = (page: PageSummary, versionId: string, version: number, label: string) =>
    Alert.alert(t`Restore ${label}?`, t`The current version stays restorable.`, [
      { text: t`Cancel`, style: "cancel" },
      {
        text: t`View`,
        onPress: () =>
          router.push({ pathname: "/page-review", params: { pageId: page.id, version } }),
      },
      {
        text: t`Restore`,
        onPress: () =>
          void restorePageVersion(page.id, versionId).then(refresh, (error: unknown) =>
            failed(errorText(error, t`Could not restore this page`))(),
          ),
      },
    ]);
  const pickVersion = (page: PageSummary) =>
    readPageVersions(page.id).then(
      (versions) =>
        presentMessageActionSheet({
          title: t`Restore earlier version`,
          cancel: t`Cancel`,
          more: t`More`,
          colorScheme,
          actions: versions.map(({ id, version, savedAt }) => {
            const text = `v${version} (${formatActivityRelativeTime(savedAt)})`;
            return { text, onPress: () => confirmRestore(page, id, version, text) };
          }),
        }),
      () => setProblem(t`Could not load earlier versions`),
    );
  const act = (page: PageSummary, action: string) => {
    setProblem(null);
    if (action === "open") open(page);
    else if (action === "rename") {
      rename.ask(page.title, (title) => {
        if (!title || title === page.title) return;
        void renamePage(page.id, title).then(refresh, failed(t`Could not rename the page.`));
      });
    } else if (action === "share")
      router.push({ pathname: "/page-share", params: { pageId: page.id } });
    else if (action === "copy") {
      void getLatestPage(page.id, { refresh: true, link: true })
        .then(async (detail) => {
          // The menu was opened for a public link, so another sharing mode refreshes the list.
          if (detail.visibility === "link" && detail.shareUrl)
            await Clipboard.setStringAsync(detail.shareUrl);
          else refresh();
        })
        .catch(() => setProblem(t`Could not copy the link.`));
    } else if (action === "pin") {
      void rpc("pages/pin", { pageId: page.id, pinned: !page.pinned }).then(
        refresh,
        failed(t`Could not pin the page.`),
      );
    } else if (action === "restore") void pickVersion(page);
    else if (action === "delete") {
      Alert.alert(
        t`Delete ${ph({ name: page.title })}?`,
        t`Its link stops working. This cannot be undone.`,
        [
          { text: t`Cancel`, style: "cancel" },
          {
            text: t`Delete`,
            style: "destructive",
            onPress: () =>
              void removePage(page.id).then(refresh, failed(t`Could not delete the page.`)),
          },
        ],
      );
    }
  };
  const row = (page: PageSummary) => {
    const sharing = pageSharingLabel(page.visibility, page.spaceWide);
    const updated = formatActivityRelativeTime(page.updatedAt);
    return (
      <LongPressMenu
        key={page.id}
        colorScheme={colorScheme}
        title={page.title}
        actions={[
          { id: "open", title: t`Open`, image: "arrow.up.forward.app" },
          { id: "rename", title: t`Rename`, image: "pencil" },
          { id: "share", title: t`Share`, image: "square.and.arrow.up" },
          ...(page.visibility === "link"
            ? [{ id: "copy", title: t`Copy link`, image: "link" as const }]
            : []),
          {
            id: "pin",
            title: page.pinned ? t`Unpin from chat list` : t`Pin to chat list`,
            image: page.pinned ? "pin.slash" : "pin",
          },
          ...(page.currentVersion > 1
            ? [
                {
                  id: "restore",
                  title: t`Restore earlier version`,
                  image: "clock.arrow.circlepath" as const,
                },
              ]
            : []),
          { id: "delete", title: t`Delete`, image: "trash", attributes: { destructive: true } },
        ]}
        onPressAction={(event) => act(page, event.nativeEvent.event)}
      >
        {(onLongPress) => (
          <SettingsRow
            accessibilityRole="button"
            chevron="right"
            title={page.title}
            detail={sharing ? `${sharing} · ${updated}` : updated}
            leading={<PageIcon colors={tokens} width={26} />}
            onPress={() => open(page)}
            onLongPress={onLongPress}
          />
        )}
      </LongPressMenu>
    );
  };
  const pinned = listed.items.filter((page) => page.pinned);
  const rest = listed.items.filter((page) => !page.pinned);
  const displayedProblem = problem ?? (listed.paginationFailed ? t`Could not load pages.` : null);
  return (
    <ScrollView
      style={sideInsets}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.content}
    >
      {displayedProblem ? <ErrorText style={styles.problem}>{displayedProblem}</ErrorText> : null}
      {pinned.length ? <SettingsGroup label={t`Pinned`}>{pinned.map(row)}</SettingsGroup> : null}
      {rest.length ? <SettingsGroup>{rest.map(row)}</SettingsGroup> : null}
      {rename.dialog}
      {listed.nextCursor ? (
        <SettingsGroup>
          <SettingsRow
            key="more"
            accessibilityRole="button"
            title={t`Show more`}
            onPress={() => void showMore()}
          />
        </SettingsGroup>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
  content: { paddingVertical: 16, gap: 16 },
  message: { fontSize: 15, textAlign: "center" },
  problem: { paddingHorizontal: 20, paddingTop: 12 },
});
