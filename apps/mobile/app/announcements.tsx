import { useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/native";
import type { Announcement } from "@rakazo/contracts";
import {
  ANNOUNCEMENT_BODY_MAX_LENGTH,
  ANNOUNCEMENT_TITLE_MAX_LENGTH,
  announcementDraft,
  announcementDraftReady,
  announcementWrite,
} from "@rakazo/contracts";
import { Stack, useIsFocused } from "expo-router";
import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { EmptyState } from "../components/ui/empty-state";
import { errorText } from "../lib/api/user-error";
import { formatActivityRelativeTime } from "../lib/inbox/activity";
import { useSideInsets } from "../lib/layout/side-insets";
import { native, useMobileTokens, useResolvedAppearance } from "../lib/native/native";
import { rpcQuery, useSave } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";

export default function AnnouncementsScreen() {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const colorScheme = useResolvedAppearance();
  const insets = useSideInsets();
  const focused = useIsFocused();
  const listRead = rpcQuery("announcements/list");
  const feed = useScreenQuery(listRead);
  const [editor, setEditor] = useState<Announcement | "new" | null>(null);
  const markedRead = useRef(false);
  const remove = useSave({
    save: async (id: string, send) => {
      await send("announcements/remove", { id });
    },
    stale: [listRead.queryKey],
    onFailed: (error) => Alert.alert(errorText(error, t`Could not delete announcement`)),
  });

  const markRead = useSave({
    save: async (_: undefined, send) => {
      await send("announcements/markRead", undefined);
    },
    stale: [listRead.queryKey],
  });

  useEffect(() => {
    if (!focused || !feed.data || markedRead.current || feed.data.unreadCount === 0) return;
    markedRead.current = true;
    markRead.run(undefined);
  }, [focused, feed.data, markRead]);

  const items = feed.data?.items ?? [];
  const canManage = feed.data?.canManage === true;

  return (
    <View style={[styles.page, insets, { backgroundColor: tokens.background }]}>
      <Stack.Screen
        options={{
          title: t`Announcements`,
          headerRight: canManage
            ? () => (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t`New announcement`}
                  onPress={() => setEditor("new")}
                >
                  <Text style={{ color: tokens.foreground }}>{t`New`}</Text>
                </Pressable>
              )
            : undefined,
        }}
      />
      {editor ? (
        <AnnouncementEditor
          announcement={editor === "new" ? null : editor}
          onClose={() => setEditor(null)}
        />
      ) : feed.isPending ? null : items.length === 0 ? (
        <EmptyState
          title={t`No announcements yet`}
          action={
            canManage ? { label: t`New announcement`, onPress: () => setEditor("new") } : undefined
          }
        />
      ) : (
        <ScrollView contentContainerStyle={styles.feed}>
          {items.map((item) => (
            <View key={item.id} style={styles.card}>
              <View style={styles.cardHeader}>
                <Text style={[styles.title, { color: tokens.foreground }]}>{item.title}</Text>
                {canManage ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t`Announcement options`}
                    onPress={() =>
                      Alert.alert(item.title, undefined, [
                        { text: t`Edit`, onPress: () => setEditor(item) },
                        {
                          text: t`Delete`,
                          style: "destructive",
                          onPress: () =>
                            Alert.alert(t`Delete this announcement?`, undefined, [
                              { text: t`Cancel`, style: "cancel" },
                              {
                                text: t`Delete`,
                                style: "destructive",
                                onPress: () => remove.run(item.id),
                              },
                            ]),
                        },
                        { text: t`Cancel`, style: "cancel" },
                      ])
                    }
                  >
                    <Text style={{ color: tokens.mutedForeground }}>{t`Edit`}</Text>
                  </Pressable>
                ) : null}
              </View>
              <View style={styles.metaRow}>
                {item.pinned ? (
                  <Text style={[styles.meta, { color: tokens.mutedForeground }]}>{t`Pinned`}</Text>
                ) : null}
                {item.authorName ? (
                  <Text style={[styles.meta, { color: tokens.mutedForeground }]}>
                    {item.authorName}
                  </Text>
                ) : null}
                <Text style={[styles.meta, { color: tokens.mutedForeground }]}>
                  {formatActivityRelativeTime(item.updatedAt)}
                </Text>
              </View>
              <ChatMarkdown palette={tokens} colorScheme={colorScheme}>
                {item.body}
              </ChatMarkdown>
            </View>
          ))}
        </ScrollView>
      )}
    </View>
  );
}

function AnnouncementEditor({
  announcement,
  onClose,
}: {
  announcement: Announcement | null;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const draft = announcementDraft(announcement);
  const [title, setTitle] = useState(draft.title);
  const [body, setBody] = useState(draft.body);
  const [pinned, setPinned] = useState(draft.pinned);
  const save = useSave({
    save: async (_: undefined, send) => {
      const input = announcementWrite(title, body, pinned);
      if (announcement) await send("announcements/update", { id: announcement.id, ...input });
      else await send("announcements/create", input);
    },
    stale: [rpcQuery("announcements/list").queryKey],
    onSaved: onClose,
    onFailed: (error) =>
      Alert.alert(
        errorText(
          error,
          announcement ? t`Could not save announcement` : t`Could not publish announcement`,
        ),
      ),
  });
  const ready = announcementDraftReady(title, body);
  return (
    <ScrollView contentContainerStyle={styles.editor}>
      <TextInput
        value={title}
        onChangeText={setTitle}
        placeholder={t`Title`}
        maxLength={ANNOUNCEMENT_TITLE_MAX_LENGTH}
        placeholderTextColor={tokens.mutedForeground}
        style={[styles.input, { color: tokens.foreground, borderColor: native.separator }]}
      />
      <TextInput
        value={body}
        onChangeText={setBody}
        placeholder={t`Message`}
        maxLength={ANNOUNCEMENT_BODY_MAX_LENGTH}
        placeholderTextColor={tokens.mutedForeground}
        multiline
        style={[
          styles.input,
          styles.body,
          { color: tokens.foreground, borderColor: native.separator },
        ]}
      />
      <View style={styles.pinRow}>
        <Text style={{ color: tokens.foreground }}>{t`Pin`}</Text>
        <Switch value={pinned} onValueChange={setPinned} />
      </View>
      <View style={styles.actions}>
        <Pressable accessibilityRole="button" onPress={onClose}>
          <Text style={{ color: tokens.mutedForeground }}>{t`Cancel`}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={!ready || save.pending}
          onPress={() => save.run(undefined)}
        >
          <Text style={{ color: tokens.foreground }}>{announcement ? t`Save` : t`Publish`}</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  feed: { padding: 16, gap: 20 },
  card: { gap: 8 },
  cardHeader: { flexDirection: "row", alignItems: "center", gap: 8 },
  title: { flex: 1, fontSize: 18, fontWeight: "600" },
  metaRow: { flexDirection: "row", flexWrap: "wrap", gap: 12 },
  meta: { fontSize: 13 },
  editor: { padding: 16, gap: 12 },
  input: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, fontSize: 16 },
  body: { minHeight: 160, textAlignVertical: "top" },
  pinRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  actions: { flexDirection: "row", justifyContent: "flex-end", gap: 16 },
});
