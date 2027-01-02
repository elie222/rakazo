import { useLingui } from "@lingui/react/macro";
import type { MailFolderView, MailThreadSummaryDto } from "@rakazo/contracts";
import { MAIL_FOLDERS } from "@rakazo/contracts";
import type { ReplyDraft } from "@rakazo/core";
import {
  afterReplySent,
  botsForMailboxClaim,
  formatMailTimestamp,
  selectedMailbox,
  typeReply,
} from "@rakazo/core";
import { Stack, useIsFocused, useRouter } from "expo-router";
import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  Alert,
  BackHandler,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { HeaderFilterMenuFallback } from "../../components/native/header-filter-menu";
import { NativeActionButton } from "../../components/native/native-action-button";
import { EmptyState } from "../../components/ui/empty-state";
import { ErrorText } from "../../components/ui/error-text";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { WorkspaceAppIllustration } from "../../components/ui/workspace-app-illustration";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { errorText } from "../../lib/api/user-error";
import { CallKeyboardContext } from "../../lib/calls/call-keyboard-context";
import { useSideInsets } from "../../lib/layout/side-insets";
import { useMailThreads } from "../../lib/mail/use-mail-threads";
import { presentMessageActionSheet } from "../../lib/messages/message-action-sheet";
import { native, useResolvedAppearance, useThemedStyles } from "../../lib/native/native";
import { iosAtLeast } from "../../lib/native/native-controls";
import { useScreenHeader } from "../../lib/navigation/screen-header";
import { accountRpcQuery, refreshRpcQueries, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { useBackToSettings } from "../../lib/settings/back-to-settings";

export default function MailScreen() {
  useBackToSettings();
  const { t } = useLingui();
  const router = useRouter();
  const colorScheme = useResolvedAppearance();
  const styles = useThemedStyles(createStyles);
  const sideInsets = useSideInsets();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const call = useContext(CallKeyboardContext);

  const [selectedMailboxId, setSelectedMailboxId] = useState<string | null>(null);
  const [folder, setFolder] = useState<MailFolderView>("inbox");
  const [selectedThread, setSelectedThread] = useState<{
    mailboxId: string;
    threadId: string;
  } | null>(null);
  const [draft, setDraft] = useState<ReplyDraft>({ text: "" });
  const replyText = draft.text;
  const [refreshing, setRefreshing] = useState(false);

  const mailboxesRead = rpcQuery("mail/mailboxes");
  const mailboxesQuery = useScreenQuery(mailboxesRead);
  const mailboxes = mailboxesQuery.data ?? [];
  const noMailboxes = mailboxesQuery.isSuccess && mailboxes.length === 0;
  const botsQuery = useScreenQuery(rpcQuery("bots/list"), {
    enabled: noMailboxes,
    onForeground: false,
  });
  const meQuery = useScreenQuery(accountRpcQuery("me"), {
    enabled: noMailboxes,
    onForeground: false,
  });
  const emailAddressesQuery = useScreenQuery(rpcQuery("bots/emailAddresses"), {
    enabled: noMailboxes,
    onForeground: false,
  });
  const claimableBots = useMemo(
    () => botsForMailboxClaim(botsQuery.data ?? [], meQuery.data?.userId),
    [botsQuery.data, meQuery.data?.userId],
  );
  const emailDomain = emailAddressesQuery.data?.domain ?? null;
  const activeMailbox = selectedMailbox(mailboxes, selectedMailboxId);
  const activeMailboxId = activeMailbox?.id ?? null;

  const conversations = useMailThreads(
    { mailboxId: activeMailboxId, folder },
    { enabled: mailboxes.length > 0 },
  );

  const threadDetailRead = rpcQuery("mail/thread", {
    mailboxId: selectedThread?.mailboxId ?? "",
    threadId: selectedThread?.threadId ?? "",
  });
  const threadDetailQuery = useScreenQuery(threadDetailRead, {
    enabled: Boolean(selectedThread),
  });

  useEffect(() => {
    setDraft({ text: "" });
  }, [selectedThread?.mailboxId, selectedThread?.threadId]);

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
    stale: [mailboxesRead.queryKey, conversations.queryKey, threadDetailRead.queryKey],
    onFailed: (cause) => Alert.alert(t`Mail`, errorText(cause, t`Could not update conversation`)),
  });

  const sendReply = useSave({
    save: async (
      input: { mailboxId: string; to: string[]; text: string; inReplyToMessageId?: string },
      send,
    ) => {
      await send("mail/send", input);
    },
    stale: [conversations.queryKey, threadDetailRead.queryKey],
    onSaved: () => setDraft((current) => afterReplySent(current, draft)),
    onFailed: (cause) => Alert.alert(t`Mail`, errorText(cause, t`Could not send reply`)),
  });

  const folderLabels: Record<MailFolderView, string> = {
    inbox: t`Inbox`,
    unread: t`Unread`,
    sent: t`Sent`,
    archived: t`Archived`,
  };

  const closeThread = useCallback(() => {
    setSelectedThread(null);
    setDraft({ text: "" });
  }, []);

  // Back leaves the open conversation for the list instead of leaving Mail.
  useEffect(() => {
    if (!selectedThread || !focused) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      closeThread();
      return true;
    });
    return () => subscription.remove();
  }, [selectedThread, focused, closeThread]);

  const detail = selectedThread ? threadDetailQuery.data : undefined;
  const latest = detail?.messages.at(-1);
  const isArchived = detail ? detail.messages.every((m) => m.archivedAt !== null) : false;

  const filterMenuItems = useMemo(() => {
    const items: Array<{ id: string; label: string; selected: boolean }> = MAIL_FOLDERS.map(
      (id) => ({
        id: `folder:${id}`,
        label: folderLabels[id],
        selected: folder === id,
      }),
    );
    if (mailboxes.length > 1) {
      for (const mailbox of mailboxes) {
        items.push({
          id: `mailbox:${mailbox.id}`,
          label: mailbox.displayName,
          selected: mailbox.id === activeMailboxId,
        });
      }
    }
    return items;
  }, [folder, folderLabels, mailboxes, activeMailboxId]);

  const listTitle = mailboxes.length > 0 ? folderLabels[folder] : t`Mail`;

  useScreenHeader({
    title: selectedThread ? detail?.subject || t`Mail` : listTitle,
    action: selectedThread
      ? detail && latest
        ? {
            label: isArchived ? t`Move to inbox` : t`Archive`,
            prominence: "secondary",
            disabled: setThreadState.pending,
            onPress: () =>
              setThreadState.run({
                mailboxId: detail.mailboxId,
                threadId: detail.id,
                throughMessageId: latest.id,
                archived: !isArchived,
              }),
          }
        : null
      : mailboxes.length > 0
        ? {
            kind: "menu",
            label: t`Filter`,
            symbol:
              folder === "inbox"
                ? "line.3.horizontal.decrease.circle"
                : "line.3.horizontal.decrease.circle.fill",
            items: filterMenuItems,
            onSelect: (id) => {
              if (id.startsWith("folder:")) {
                const next = id.slice("folder:".length) as MailFolderView;
                if (MAIL_FOLDERS.includes(next)) setFolder(next);
              } else if (id.startsWith("mailbox:")) {
                setSelectedMailboxId(id.slice("mailbox:".length));
              }
            },
            Fallback: HeaderFilterMenuFallback,
          }
        : null,
  });

  const readerHeaderBack = selectedThread ? (
    <Stack.Screen
      options={{
        headerBackVisible: false,
        gestureEnabled: false,
        ...(iosAtLeast(26)
          ? {
              unstable_headerLeftItems: () => [
                {
                  type: "button" as const,
                  label: t`Back`,
                  icon: { type: "sfSymbol" as const, name: "chevron.backward" },
                  onPress: closeThread,
                },
              ],
            }
          : {
              headerLeft: () => (
                <NativeActionButton
                  fill={false}
                  label={t`Back`}
                  prominence="secondary"
                  onPress={closeThread}
                />
              ),
            }),
      }}
    />
  ) : (
    <Stack.Screen
      options={{
        headerBackVisible: true,
        gestureEnabled: true,
        headerLeft: undefined,
        ...(iosAtLeast(26) ? { unstable_headerLeftItems: undefined } : {}),
      }}
    />
  );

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
    setDraft({ text: "" });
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

  if (mailboxesQuery.isPending && !mailboxesQuery.data) {
    return (
      <View style={styles.center}>
        <LoadingIndicator />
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
    const emptyAction =
      emailDomain && claimableBots.length > 0
        ? {
            label: t`Give a bot an email address`,
            prominence: "primary" as const,
            onPress: () => {
              if (claimableBots.length === 1) {
                router.push({
                  pathname: "/bot-profile",
                  params: { botId: claimableBots[0]!.id },
                });
                return;
              }
              presentMessageActionSheet({
                title: t`Choose a bot`,
                cancel: t`Cancel`,
                more: t`More`,
                colorScheme,
                actions: claimableBots.map((bot) => ({
                  text: bot.name,
                  onPress: () =>
                    router.push({ pathname: "/bot-profile", params: { botId: bot.id } }),
                })),
              });
            },
          }
        : emailDomain && botsQuery.isSuccess && claimableBots.length === 0
          ? {
              label: t`Create a bot`,
              prominence: "primary" as const,
              onPress: () => router.push("/new-bot"),
            }
          : undefined;
    return (
      <EmptyState
        media={<WorkspaceAppIllustration app="mail" />}
        title={t`No bot mailboxes yet`}
        message={
          emailAddressesQuery.isSuccess && emailAddressesQuery.data === null
            ? t`Bot email addresses aren't enabled on this server.`
            : undefined
        }
        action={emptyAction}
        style={[styles.screen, sideInsets]}
      />
    );
  }

  // Thread reader view
  if (selectedThread) {
    const lastInbound = detail ? [...detail.messages].reverse().find((m) => !m.sent) : undefined;
    const newestTarget = {
      address: lastInbound?.fromAddress ?? latest?.to[0] ?? "",
      inReplyToMessageId: lastInbound?.id ?? latest?.id,
    };
    const target = draft.target ?? newestTarget;
    const replyTo = target.address;
    const canReply = Boolean(detail && mailboxes.find((m) => m.id === detail.mailboxId)?.address);

    return (
      <KeyboardAvoidingView behavior="padding" enabled={!call} style={[styles.screen, sideInsets]}>
        {readerHeaderBack}
        {threadDetailQuery.isPending && !detail ? (
          <View style={styles.center}>
            <LoadingIndicator />
          </View>
        ) : threadDetailQuery.isError && !detail ? (
          <LoadFailure
            message={errorText(threadDetailQuery.error, t`Couldn't load conversation`)}
            onRetry={() => void threadDetailQuery.refetch()}
          />
        ) : detail ? (
          <>
            <ScrollView
              style={styles.flex}
              contentContainerStyle={styles.readerContent}
              contentInsetAdjustmentBehavior="automatic"
              keyboardShouldPersistTaps="handled"
            >
              <Text style={styles.subjectTitle}>{detail.subject || t`(No subject)`}</Text>
              {detail.messages.map((message) => (
                <View key={message.id} style={styles.messageCard}>
                  <View style={styles.rowBetween}>
                    <Text style={styles.senderName} numberOfLines={1}>
                      {message.fromName || message.fromAddress}
                    </Text>
                    <Text style={styles.timestamp}>
                      {formatMailTimestamp(message.receivedAt, "compact")}
                    </Text>
                  </View>
                  <Text style={styles.recipients} numberOfLines={1}>
                    {`${t`To:`} ${message.to.join(", ")}`}
                  </Text>
                  <Text style={styles.bodyText}>{message.text}</Text>
                </View>
              ))}
            </ScrollView>

            {replyTo && canReply ? (
              <View style={[styles.replyBar, { paddingBottom: Math.max(12, insets.bottom) }]}>
                <TextInput
                  style={styles.replyInput}
                  value={replyText}
                  onChangeText={(text) =>
                    setDraft((current) => typeReply(current, text, newestTarget))
                  }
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
                      inReplyToMessageId: target.inReplyToMessageId,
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
      </KeyboardAvoidingView>
    );
  }

  return (
    <View style={[styles.screen, sideInsets]}>
      {readerHeaderBack}
      {!conversations.threads ? (
        conversations.error ? (
          <LoadFailure
            message={errorText(conversations.error, t`Couldn't load mail`)}
            onRetry={conversations.retry}
          />
        ) : (
          <View style={styles.center}>
            <LoadingIndicator />
          </View>
        )
      ) : (
        <FlatList
          key={conversations.listKey}
          contentInsetAdjustmentBehavior="automatic"
          data={conversations.threads}
          keyExtractor={(item) => item.id}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />
          }
          ListEmptyComponent={<EmptyState title={t`No conversations`} />}
          ListFooterComponent={
            conversations.hasOlder ? (
              <View style={styles.footer}>
                {conversations.olderFailed ? (
                  <ErrorText>{errorText(conversations.error, t`Couldn't load mail`)}</ErrorText>
                ) : null}
                <NativeActionButton
                  label={t`Load more`}
                  variant="text"
                  prominence="secondary"
                  busy={conversations.loadingOlder}
                  onPress={conversations.loadOlder}
                />
              </View>
            ) : undefined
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
                <Text style={styles.timestamp}>
                  {formatMailTimestamp(item.lastMessageAt, "compact")}
                </Text>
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
    threadRow: {
      paddingHorizontal: 16,
      paddingVertical: 12,
      gap: 3,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderColor: native.separator,
    },
    footer: { padding: 16, gap: 8, alignItems: "center" },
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
