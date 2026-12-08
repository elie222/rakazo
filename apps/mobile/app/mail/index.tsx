import { useLingui } from "@lingui/react/macro";
import type { MailApprovalItemDto, MailFolderView, MailThreadSummaryDto } from "@rakazo/contracts";
import { useIsFocused } from "expo-router";
import { useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { LoadFailure } from "../../components/ui/load-failure";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { errorText } from "../../lib/api/user-error";
import { useSideInsets } from "../../lib/layout/side-insets";
import { native, useThemedStyles } from "../../lib/native/native";
import { refreshRpcQueries, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";

function formatMailTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export default function MailScreen() {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  const focused = useIsFocused();

  const [selectedMailboxId, setSelectedMailboxId] = useState<string | null>(null);
  const [folder, setFolder] = useState<MailFolderView>("inbox");
  const [selectedThread, setSelectedThread] = useState<{
    mailboxId: string;
    threadId: string;
  } | null>(null);
  const [replyText, setReplyText] = useState("");
  const [refreshing, setRefreshing] = useState(false);

  const mailboxesRead = rpcQuery("mail/mailboxes");
  const mailboxesQuery = useScreenQuery(mailboxesRead);
  const mailboxes = mailboxesQuery.data ?? [];

  const activeMailboxId = useMemo(() => {
    if (selectedMailboxId && mailboxes.some((m) => m.id === selectedMailboxId)) {
      return selectedMailboxId;
    }
    return mailboxes[0]?.id ?? null;
  }, [mailboxes, selectedMailboxId]);

  const threadsRead = rpcQuery("mail/threads", {
    ...(activeMailboxId ? { mailboxId: activeMailboxId } : {}),
    folder,
  });
  const threadsQuery = useScreenQuery(threadsRead, { enabled: mailboxes.length > 0 });

  const threadDetailRead = rpcQuery("mail/thread", {
    mailboxId: selectedThread?.mailboxId ?? "",
    threadId: selectedThread?.threadId ?? "",
  });
  const threadDetailQuery = useScreenQuery(threadDetailRead, {
    enabled: Boolean(selectedThread),
  });

  useSpaceChanges(
    "mail",
    () => {
      void refreshRpcQueries("mail/mailboxes");
      void refreshRpcQueries("mail/threads");
      if (selectedThread) void refreshRpcQueries("mail/thread");
    },
    focused,
  );

  const setThreadState = useSave({
    save: async (
      input: {
        mailboxId: string;
        threadId: string;
        throughMessageId?: string;
        read?: boolean;
        archived?: boolean;
      },
      send,
    ) => {
      await send("mail/setThreadState", input);
    },
    stale: [mailboxesRead.queryKey, threadsRead.queryKey, threadDetailRead.queryKey],
    onFailed: (cause) => Alert.alert(t`Mail`, errorText(cause, t`Could not update conversation`)),
  });

  const sendReply = useSave({
    save: async (
      input: { mailboxId: string; to: string[]; text: string; inReplyToMessageId?: string },
      send,
    ) => {
      await send("mail/send", input);
    },
    stale: [threadsRead.queryKey, threadDetailRead.queryKey],
    onSaved: () => setReplyText(""),
    onFailed: (cause) => Alert.alert(t`Mail`, errorText(cause, t`Could not send reply`)),
  });

  const respondApproval = useSave({
    save: async (
      input: { runId: string; threadId: string; messageId: string; decision: "allow" | "deny" },
      send,
    ) => {
      await send("mail/respondApproval", input);
    },
    stale: [threadsRead.queryKey],
    onFailed: (cause) => Alert.alert(t`Mail`, errorText(cause, t`Could not update approval`)),
  });

  const folders: Array<{ id: MailFolderView; label: string }> = [
    { id: "inbox", label: t`Inbox` },
    { id: "needs_approval", label: t`Needs approval` },
    { id: "unread", label: t`Unread` },
    { id: "sent", label: t`Sent` },
    { id: "archived", label: t`Archived` },
  ];

  async function handleRefresh() {
    setRefreshing(true);
    try {
      await Promise.all([
        refreshRpcQueries("mail/mailboxes"),
        refreshRpcQueries("mail/threads"),
        selectedThread ? refreshRpcQueries("mail/thread") : Promise.resolve(),
      ]);
    } finally {
      setRefreshing(false);
    }
  }

  function openThread(item: MailThreadSummaryDto) {
    setSelectedThread({ mailboxId: item.mailboxId, threadId: item.id });
    if (item.unread) {
      setThreadState.run({
        mailboxId: item.mailboxId,
        threadId: item.id,
        throughMessageId: item.lastMessageId,
        read: true,
      });
    }
  }

  function openApproval(item: MailApprovalItemDto) {
    if (!item.messageId) return;
    const messageId = item.messageId;
    Alert.alert(
      item.subject || t`(No subject)`,
      `${t`To:`} ${item.to.join(", ")}\n\n${item.text}`,
      [
        {
          text: t`Discard`,
          style: "destructive",
          onPress: () =>
            respondApproval.run({
              runId: item.runId,
              threadId: item.threadId,
              messageId,
              decision: "deny",
            }),
        },
        {
          text: t`Send`,
          onPress: () =>
            respondApproval.run({
              runId: item.runId,
              threadId: item.threadId,
              messageId,
              decision: "allow",
            }),
        },
        { text: t`Cancel`, style: "cancel" },
      ],
    );
  }

  if (mailboxesQuery.isPending && !mailboxesQuery.data) {
    return (
      <View style={styles.center}>
        <ActivityIndicator />
      </View>
    );
  }

  if (mailboxesQuery.isError && !mailboxesQuery.data) {
    return (
      <LoadFailure
        message={errorText(mailboxesQuery.error, t`Couldn't load mailboxes`)}
        onRetry={() => void mailboxesQuery.refetch()}
      />
    );
  }

  if (mailboxes.length === 0) {
    return (
      <View style={[styles.center, sideInsets]}>
        <Text style={styles.emptyTitle}>{t`No bot mailboxes yet`}</Text>
        <Text style={styles.emptyDetail}>
          {t`Give a bot an email address in its settings to read and send mail here.`}
        </Text>
      </View>
    );
  }

  // Thread reader view
  if (selectedThread) {
    const detail = threadDetailQuery.data;
    const latest = detail?.messages.at(-1);
    const lastInbound = detail ? [...detail.messages].reverse().find((m) => !m.sent) : undefined;
    const replyTo = lastInbound?.fromAddress ?? latest?.to[0] ?? "";
    const isArchived = detail
      ? detail.messages.every((m) => m.archivedAt !== null || m.sent)
      : false;

    return (
      <View style={[styles.screen, sideInsets]}>
        <View style={styles.readerHeader}>
          <Pressable
            accessibilityRole="button"
            onPress={() => setSelectedThread(null)}
            style={styles.headerAction}
          >
            <Text style={styles.headerActionText}>{t`Back`}</Text>
          </Pressable>
          {detail && latest ? (
            <View style={styles.readerActions}>
              <Pressable
                accessibilityRole="button"
                disabled={setThreadState.pending}
                onPress={() =>
                  setThreadState.run({
                    mailboxId: detail.mailboxId,
                    threadId: detail.id,
                    throughMessageId: latest.id,
                    archived: !isArchived,
                  })
                }
                style={styles.headerAction}
              >
                <Text style={styles.headerActionText}>
                  {isArchived ? t`Move to inbox` : t`Archive`}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>

        {threadDetailQuery.isPending && !detail ? (
          <View style={styles.center}>
            <ActivityIndicator />
          </View>
        ) : threadDetailQuery.isError && !detail ? (
          <LoadFailure
            message={errorText(threadDetailQuery.error, t`Couldn't load conversation`)}
            onRetry={() => void threadDetailQuery.refetch()}
          />
        ) : detail ? (
          <>
            <ScrollView style={styles.flex} contentContainerStyle={styles.readerContent}>
              <Text style={styles.subjectTitle}>{detail.subject || t`(No subject)`}</Text>
              {detail.messages.map((message) => (
                <View key={message.id} style={styles.messageCard}>
                  <View style={styles.rowBetween}>
                    <Text style={styles.senderName} numberOfLines={1}>
                      {message.fromName || message.fromAddress}
                    </Text>
                    <Text style={styles.timestamp}>{formatMailTime(message.receivedAt)}</Text>
                  </View>
                  <Text style={styles.recipients} numberOfLines={1}>
                    {`${t`To:`} ${message.to.join(", ")}`}
                  </Text>
                  <Text style={styles.bodyText}>{message.text}</Text>
                </View>
              ))}
            </ScrollView>

            {replyTo ? (
              <View style={styles.replyBar}>
                <TextInput
                  style={styles.replyInput}
                  value={replyText}
                  onChangeText={setReplyText}
                  placeholder={t`Reply to ${replyTo}…`}
                  multiline
                />
                <Pressable
                  accessibilityRole="button"
                  disabled={sendReply.pending || !replyText.trim()}
                  onPress={() => {
                    const trimmed = replyText.trim();
                    if (!trimmed) return;
                    sendReply.run({
                      mailboxId: detail.mailboxId,
                      to: [replyTo],
                      text: trimmed,
                      inReplyToMessageId: latest?.id,
                    });
                  }}
                  style={[
                    styles.sendButton,
                    (sendReply.pending || !replyText.trim()) && styles.sendButtonDisabled,
                  ]}
                >
                  <Text style={styles.sendButtonText}>{t`Send`}</Text>
                </Pressable>
              </View>
            ) : null}
          </>
        ) : null}
      </View>
    );
  }

  const threads = threadsQuery.data?.threads ?? [];
  const approvals = threadsQuery.data?.approvals ?? [];

  return (
    <View style={[styles.screen, sideInsets]}>
      {mailboxes.length > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chipRow}
          style={styles.chipBar}
        >
          {mailboxes.map((mailbox) => {
            const active = mailbox.id === activeMailboxId;
            return (
              <Pressable
                key={mailbox.id}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => setSelectedMailboxId(mailbox.id)}
                style={[styles.chip, active && styles.chipActive]}
              >
                <Text style={[styles.chipText, active && styles.chipTextActive]}>
                  {mailbox.displayName}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.chipRow}
        style={styles.chipBar}
      >
        {folders.map((item) => {
          const active = folder === item.id;
          return (
            <Pressable
              key={item.id}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => setFolder(item.id)}
              style={[styles.chip, active && styles.chipActive]}
            >
              <Text style={[styles.chipText, active && styles.chipTextActive]}>{item.label}</Text>
            </Pressable>
          );
        })}
      </ScrollView>

      {threadsQuery.isPending && !threadsQuery.data ? (
        <View style={styles.center}>
          <ActivityIndicator />
        </View>
      ) : threadsQuery.isError && !threadsQuery.data ? (
        <LoadFailure
          message={errorText(threadsQuery.error, t`Couldn't load mail`)}
          onRetry={() => void threadsQuery.refetch()}
        />
      ) : folder === "needs_approval" ? (
        <FlatList
          data={approvals}
          keyExtractor={(item) => item.effectId}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />
          }
          ListEmptyComponent={
            <View style={styles.emptyList}>
              <Text style={styles.emptyTitle}>{t`Nothing waiting for approval`}</Text>
            </View>
          }
          renderItem={({ item }) => (
            <Pressable onPress={() => openApproval(item)} style={styles.threadRow}>
              <View style={styles.rowBetween}>
                <Text style={styles.senderName} numberOfLines={1}>
                  {item.to.join(", ") || item.botName}
                </Text>
                <Text style={styles.timestamp}>{formatMailTime(item.createdAt)}</Text>
              </View>
              <Text style={styles.subjectLine} numberOfLines={1}>
                {item.subject || t`(No subject)`}
              </Text>
              <Text style={styles.snippet} numberOfLines={2}>
                {item.text}
              </Text>
            </Pressable>
          )}
        />
      ) : (
        <FlatList
          data={threads}
          keyExtractor={(item) => item.id}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />
          }
          ListEmptyComponent={
            <View style={styles.emptyList}>
              <Text style={styles.emptyTitle}>{t`No conversations`}</Text>
            </View>
          }
          renderItem={({ item }) => (
            <Pressable onPress={() => openThread(item)} style={styles.threadRow}>
              <View style={styles.rowBetween}>
                <View style={styles.senderWrap}>
                  {item.unread ? <View style={styles.unreadDot} /> : null}
                  <Text
                    style={[styles.senderName, item.unread && styles.unreadText]}
                    numberOfLines={1}
                  >
                    {item.fromName || item.fromAddress}
                  </Text>
                </View>
                <Text style={styles.timestamp}>{formatMailTime(item.lastMessageAt)}</Text>
              </View>
              <Text
                style={[styles.subjectLine, item.unread && styles.unreadText]}
                numberOfLines={1}
              >
                {item.subject || t`(No subject)`}
              </Text>
              <Text style={styles.snippet} numberOfLines={1}>
                {item.snippet}
              </Text>
            </Pressable>
          )}
        />
      )}
    </View>
  );
}

function createStyles() {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: native.page },
    flex: { flex: 1 },
    center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
    chipBar: {
      flexGrow: 0,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderColor: native.separator,
    },
    chipRow: { paddingHorizontal: 16, paddingVertical: 10, gap: 8 },
    chip: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 999,
      backgroundColor: native.groupedCell,
    },
    chipActive: { backgroundColor: native.label },
    chipText: { fontSize: 13, fontWeight: "500", color: native.label },
    chipTextActive: { color: native.page },
    threadRow: {
      paddingHorizontal: 16,
      paddingVertical: 12,
      gap: 3,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderColor: native.separator,
    },
    rowBetween: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
    },
    senderWrap: { flexDirection: "row", alignItems: "center", gap: 6, flex: 1 },
    unreadDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: native.label },
    senderName: { fontSize: 15, fontWeight: "500", color: native.label, flexShrink: 1 },
    unreadText: { fontWeight: "700" },
    timestamp: { fontSize: 12, color: native.secondaryLabel },
    subjectLine: { fontSize: 14, color: native.label },
    snippet: { fontSize: 13, color: native.secondaryLabel },
    emptyList: { padding: 32, alignItems: "center" },
    emptyTitle: { fontSize: 16, fontWeight: "600", color: native.label, textAlign: "center" },
    emptyDetail: {
      fontSize: 14,
      color: native.secondaryLabel,
      textAlign: "center",
      marginTop: 6,
    },
    readerHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: 16,
      paddingVertical: 10,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderColor: native.separator,
    },
    readerActions: { flexDirection: "row", gap: 12 },
    headerAction: { paddingVertical: 4, paddingHorizontal: 6 },
    headerActionText: { fontSize: 15, fontWeight: "500", color: native.label },
    readerContent: { padding: 16, gap: 12 },
    subjectTitle: { fontSize: 20, fontWeight: "600", color: native.label, marginBottom: 4 },
    messageCard: {
      padding: 14,
      borderRadius: 12,
      backgroundColor: native.groupedCell,
      gap: 6,
    },
    recipients: { fontSize: 12, color: native.secondaryLabel },
    bodyText: { fontSize: 15, lineHeight: 21, color: native.label },
    replyBar: {
      flexDirection: "row",
      alignItems: "flex-end",
      gap: 8,
      padding: 12,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: native.separator,
    },
    replyInput: {
      flex: 1,
      minHeight: 38,
      maxHeight: 110,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 10,
      backgroundColor: native.groupedCell,
      color: native.label,
      fontSize: 15,
    },
    sendButton: {
      paddingHorizontal: 14,
      paddingVertical: 9,
      borderRadius: 10,
      backgroundColor: native.label,
    },
    sendButtonDisabled: { opacity: 0.4 },
    sendButtonText: { fontSize: 14, fontWeight: "600", color: native.page },
  });
}
