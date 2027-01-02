import { useLingui } from "@lingui/react/macro";
import type {
  CardAnswer,
  DashboardCardItem,
  DashboardCardStatus,
  LoginFieldInput,
} from "@rakazo/contracts";
import {
  dashboardMessagePlainText,
  dashboardThreadTarget,
  formatDashboardCardAge,
  isApprovalAskBlock,
  nextDashboardCardId,
} from "@rakazo/core";
import { dashboardKindLabel, dashboardTriggerLabel } from "@rakazo/i18n/workspace-apps";
import { mobileRadius, typeScale } from "@rakazo/ui-tokens";
import { Stack, useIsFocused, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  BackHandler,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppConnectCard } from "../../components/cards/AppConnectCard";
import { AskActions } from "../../components/cards/AskActions";
import { AskTitle } from "../../components/cards/AskTitle";
import { ChoiceCard } from "../../components/cards/ChoiceCard";
import { McpApprovalCard } from "../../components/cards/McpApprovalCard";
import { OutgoingDraftCard } from "../../components/cards/OutgoingDraftCard";
import { ThreadCard } from "../../components/cards/ThreadCard";
import { ToolQuestionCard } from "../../components/cards/ToolQuestionCard";
import { AskBlock } from "../../components/thread/ask-block";
import { EmptyState } from "../../components/ui/empty-state";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { WorkspaceAppIllustration } from "../../components/ui/workspace-app-illustration";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { errorText } from "../../lib/api/user-error";
import { useSideInsets } from "../../lib/layout/side-insets";
import { useMobileTokens } from "../../lib/native/native";
import { refreshRpcQueries, rpcQuery, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { useBackToSettings } from "../../lib/settings/back-to-settings";

export default function DashboardScreen() {
  useBackToSettings();
  const { t } = useLingui();
  const router = useRouter();
  const tokens = useMobileTokens();
  const sideInsets = useSideInsets();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();

  const [status, setStatus] = useState<DashboardCardStatus>("pending");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const listRead = rpcQuery("dashboard/list", { status });
  const listQuery = useScreenQuery(listRead);
  const items = listQuery.data?.items ?? [];
  const pendingCount = listQuery.data?.pendingCount ?? 0;

  useSpaceChanges(
    "runs",
    () => {
      void refreshRpcQueries("dashboard/list");
    },
    focused,
  );

  const selectedItem = useMemo(
    () => (selectedId ? (items.find((item) => item.id === selectedId) ?? null) : null),
    [items, selectedId],
  );

  useEffect(() => {
    if (!selectedItem) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      setSelectedId(null);
      return true;
    });
    return () => sub.remove();
  }, [selectedItem]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshRpcQueries("dashboard/list");
    } finally {
      setRefreshing(false);
    }
  }, []);

  const handleAnswered = useCallback(
    async (answeredId: string) => {
      setSelectedId(nextDashboardCardId(items, answeredId));
      await refreshRpcQueries("dashboard/list");
    },
    [items],
  );

  if (selectedItem) {
    return (
      <DashboardDetailView
        key={selectedItem.id}
        item={selectedItem}
        onBack={() => setSelectedId(null)}
        onOpenChat={() => {
          if (selectedItem.groupId) {
            router.push({ pathname: "/group-thread", params: { groupId: selectedItem.groupId } });
          } else {
            router.push({ pathname: "/thread", params: { botId: selectedItem.botId } });
          }
        }}
        onAnswered={() => handleAnswered(selectedItem.id)}
      />
    );
  }

  return (
    <View style={[styles.root, { backgroundColor: tokens.background }]}>
      <Stack.Screen options={{ title: t`Dashboard` }} />

      <View
        style={[
          styles.segmentedWrap,
          {
            paddingLeft: Math.max(16, sideInsets.paddingLeft),
            paddingRight: Math.max(16, sideInsets.paddingRight),
            borderBottomColor: tokens.border,
          },
        ]}
      >
        <View style={[styles.segmented, { backgroundColor: tokens.secondary }]}>
          {(["pending", "resolved"] as const).map((tab) => {
            const active = status === tab;
            return (
              <Pressable
                key={tab}
                testID={`dashboard-tab-${tab}`}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => setStatus(tab)}
                style={[styles.segmentButton, active && { backgroundColor: tokens.card }]}
              >
                <Text
                  style={[
                    styles.segmentLabel,
                    { color: active ? tokens.foreground : tokens.mutedForeground },
                  ]}
                >
                  {tab === "pending"
                    ? pendingCount > 0
                      ? t`Pending (${pendingCount})`
                      : t`Pending`
                    : t`Resolved`}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {listQuery.isPending ? (
        <LoadingIndicator />
      ) : listQuery.isError ? (
        <LoadFailure
          message={errorText(listQuery.error, t`Could not load cards.`)}
          onRetry={onRefresh}
        />
      ) : items.length === 0 ? (
        <EmptyState
          media={<WorkspaceAppIllustration app="dashboard" />}
          title={status === "pending" ? t`All caught up` : t`No resolved cards yet`}
          message={
            status === "pending"
              ? t`Nothing waiting on you. Bot approvals and questions will land here.`
              : t`Cards you approve, answer, or dismiss will show up here.`
          }
        />
      ) : (
        <FlatList
          data={items}
          keyExtractor={(item) => item.id}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
          contentContainerStyle={{
            paddingBottom: Math.max(24, insets.bottom + 16),
            paddingLeft: sideInsets.paddingLeft,
            paddingRight: sideInsets.paddingRight,
          }}
          renderItem={({ item }) => (
            <Pressable
              testID={`dashboard-row-${item.id}`}
              onPress={() => setSelectedId(item.id)}
              style={({ pressed }) => [
                styles.row,
                {
                  borderBottomColor: tokens.border,
                  backgroundColor: pressed ? tokens.secondary : "transparent",
                },
              ]}
            >
              <View style={styles.rowHeader}>
                <View style={styles.botRow}>
                  <View style={[styles.botDot, { backgroundColor: item.botAvatarColor }]} />
                  <Text numberOfLines={1} style={[styles.botName, { color: tokens.foreground }]}>
                    {item.groupName ?? item.botName}
                  </Text>
                </View>
                <Text style={[styles.meta, { color: tokens.mutedForeground }]}>
                  {formatDashboardCardAge(item.createdAt)}
                </Text>
              </View>
              <Text numberOfLines={2} style={[styles.rowTitle, { color: tokens.foreground }]}>
                {item.title}
              </Text>
              <Text style={[styles.meta, { color: tokens.mutedForeground }]}>
                {dashboardTriggerLabel(item.trigger)} / {dashboardKindLabel(item.kind)}
              </Text>
            </Pressable>
          )}
        />
      )}
    </View>
  );
}

function DashboardDetailView({
  item,
  onBack,
  onOpenChat,
  onAnswered,
}: {
  item: DashboardCardItem;
  onBack: () => void;
  onOpenChat: () => void;
  onAnswered: () => Promise<void>;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const insets = useSafeAreaInsets();
  const sideInsets = useSideInsets();

  const target = useMemo(() => dashboardThreadTarget(item), [item]);

  const contextQuery = useScreenQuery(
    rpcQuery("threads/messages", {
      ...target,
      around: { messageId: item.messageId },
    }),
  );

  const messages = useMemo(() => {
    const all = contextQuery.data?.messages ?? [];
    return all.filter((msg) => msg.seq <= item.seq).sort((a, b) => a.seq - b.seq);
  }, [contextQuery.data?.messages, item.seq]);

  const preceding = useMemo(
    () => messages.filter((msg) => msg.id !== item.messageId).slice(-6),
    [messages, item.messageId],
  );
  const cardMessage = useMemo(
    () => messages.find((msg) => msg.id === item.messageId),
    [messages, item.messageId],
  );
  const cardProse = cardMessage ? dashboardMessagePlainText(cardMessage) : "";

  type AskAnswerPayload = {
    answer: CardAnswer["answer"];
    fields?: readonly LoginFieldInput[];
    remember?: false;
    dismiss?: true;
  };

  const pendingAnswerRef = useRef<{
    resolve: () => void;
    reject: (error: Error) => void;
  } | null>(null);

  const answerSave = useSave({
    save: async (payload: AskAnswerPayload, send) => {
      if (!item.runId) throw new Error(t`This prompt is no longer awaiting an answer.`);
      const askBlock = item.block.kind === "ask" ? item.block : null;
      await send("threads/answer", {
        ...target,
        runId: item.runId,
        messageId: item.messageId,
        ...(askBlock?.approvalEffectId ? { approvalEffectId: askBlock.approvalEffectId } : {}),
        answer: payload.answer,
        ...(payload.fields ? { fields: [...payload.fields] } : {}),
        ...(payload.remember === false ? { remember: false } : {}),
        ...(payload.dismiss ? { dismiss: true } : {}),
      });
    },
    onSaved: () => {
      const pending = pendingAnswerRef.current;
      pendingAnswerRef.current = null;
      pending?.resolve();
      void onAnswered();
    },
    onFailed: (error) => {
      const pending = pendingAnswerRef.current;
      pendingAnswerRef.current = null;
      pending?.reject(error);
      Alert.alert(t`Could not submit answer`, errorText(error, t`Please try again.`));
    },
  });

  const dismissSave = useSave({
    save: async (_: undefined, send) => {
      await send("dashboard/dismiss", {
        messageId: item.messageId,
        blockIndex: item.blockIndex,
      });
    },
    onSaved: () => {
      void onAnswered();
    },
    onFailed: (error) => {
      Alert.alert(t`Could not dismiss card`, errorText(error, t`Please try again.`));
    },
  });

  const answerAsk = (
    answer: CardAnswer["answer"],
    fields?: readonly LoginFieldInput[],
    remember?: false,
    dismiss?: true,
  ) => {
    if (pendingAnswerRef.current) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      pendingAnswerRef.current = { resolve, reject };
      answerSave.run({ answer, fields, remember, dismiss });
    });
  };

  return (
    <View style={[styles.root, { backgroundColor: tokens.background }]}>
      <Stack.Screen
        options={{
          title: item.groupName ?? item.botName,
          headerLeft: () => (
            <Pressable onPress={onBack} hitSlop={8} accessibilityRole="button">
              <Text style={[styles.headerAction, { color: tokens.foreground }]}>{t`Back`}</Text>
            </Pressable>
          ),
          headerRight: () => (
            <View style={styles.headerActions}>
              {item.status === "pending" ? (
                <Pressable
                  onPress={() => dismissSave.run(undefined)}
                  disabled={dismissSave.pending}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={t`Dismiss`}
                >
                  <Text style={[styles.headerAction, { color: tokens.mutedForeground }]}>
                    {t`Dismiss`}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                onPress={onOpenChat}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={t`Open chat`}
              >
                <Text style={[styles.headerAction, { color: tokens.foreground }]}>{t`Chat`}</Text>
              </Pressable>
            </View>
          ),
        }}
      />

      <ScrollView
        contentContainerStyle={[
          styles.detailBody,
          {
            paddingLeft: Math.max(16, sideInsets.paddingLeft),
            paddingRight: Math.max(16, sideInsets.paddingRight),
            paddingBottom: Math.max(32, insets.bottom + 20),
          },
        ]}
      >
        <View style={styles.metaRow}>
          <Text style={[styles.meta, { color: tokens.mutedForeground }]}>
            {dashboardTriggerLabel(item.trigger)}
          </Text>
          <Text style={[styles.meta, { color: tokens.mutedForeground }]}>
            {formatDashboardCardAge(item.createdAt)}
          </Text>
        </View>

        {contextQuery.isPending ? (
          <LoadingIndicator />
        ) : (
          <>
            {preceding.map((msg) => {
              const text = dashboardMessagePlainText(msg);
              if (!text) return null;
              if (msg.role === "user") {
                return (
                  <View
                    key={msg.id}
                    style={[styles.userBubble, { backgroundColor: tokens.secondary }]}
                  >
                    <Text style={[styles.prose, { color: tokens.foreground }]}>{text}</Text>
                  </View>
                );
              }
              return (
                <View key={msg.id} style={[styles.botContext, { borderLeftColor: tokens.border }]}>
                  <Text style={[styles.prose, { color: tokens.mutedForeground }]}>{text}</Text>
                </View>
              );
            })}
            {cardProse ? (
              <Text style={[styles.prose, { color: tokens.foreground }]}>{cardProse}</Text>
            ) : null}
          </>
        )}

        <MobileDashboardCard
          item={item}
          target={target}
          onAnswerAsk={answerAsk}
          onDone={onAnswered}
        />
      </ScrollView>
    </View>
  );
}

function MobileDashboardCard({
  item,
  target,
  onAnswerAsk,
  onDone,
}: {
  item: DashboardCardItem;
  target: { botId: string } | { groupId: string };
  onAnswerAsk: (
    answer: CardAnswer["answer"],
    fields?: readonly LoginFieldInput[],
    remember?: false,
    dismiss?: true,
  ) => Promise<void>;
  onDone: () => Promise<void>;
}) {
  const tokens = useMobileTokens();
  const { block, botId, threadId, messageId, runId, canAnswer } = item;

  if (block.kind === "choice") {
    return <ChoiceCard botId={botId} block={block} onDone={onDone} />;
  }
  if (block.kind === "mcp_approval") {
    return (
      <McpApprovalCard
        botId={botId}
        threadId={threadId}
        messageId={messageId}
        block={block}
        onDone={onDone}
      />
    );
  }
  if (block.kind === "app_connect") {
    return (
      <AppConnectCard
        botId={botId}
        threadId={threadId}
        messageId={messageId}
        block={block}
        onDone={onDone}
      />
    );
  }
  if (block.kind === "tool_question") {
    return (
      <ToolQuestionCard
        block={block}
        messageId={messageId}
        target={target}
        canAnswer={canAnswer}
        onDone={onDone}
      />
    );
  }
  if (block.kind !== "ask") return null;

  if (block.outgoingDraft) {
    return (
      <OutgoingDraftCard
        block={block}
        messageId={messageId}
        runId={runId}
        target={target}
        canAnswer={canAnswer && Boolean(runId)}
      />
    );
  }
  if (block.input === "secret" || block.input === "text" || block.questions) {
    return (
      <AskBlock
        ask={block}
        messageId={messageId}
        canAnswer={canAnswer}
        canDismiss={canAnswer}
        onAnswer={(text, fields, remember) => onAnswerAsk(text, fields, remember)}
        onDismiss={() => onAnswerAsk("", undefined, undefined, true)}
        actionProps={{}}
      />
    );
  }
  return (
    <ThreadCard testID="dashboard-ask-card" sizing="thread" gap={10}>
      <AskTitle
        block={block}
        muted={block.status === "answered"}
        textProps={{ accessibilityRole: "header" }}
        onAnswer={canAnswer ? (answer) => onAnswerAsk(answer) : undefined}
      />
      {block.detail ? (
        <Text style={[styles.detailText, { color: tokens.mutedForeground }]}>{block.detail}</Text>
      ) : null}
      {block.actions && block.actions.length > 0 ? (
        <AskActions
          actions={block.actions}
          site={block.site}
          approval={isApprovalAskBlock(block)}
          routineUpdate={Boolean(block.routineUpdate)}
          emailEnvelope={Boolean(block.emailEnvelope)}
          disabled={!canAnswer}
          selectedAnswer={block.answer}
          multiple={block.multiple}
          selectedIds={block.selectedIds}
          otherAnswer={block.otherAnswer}
          onAnswer={onAnswerAsk}
        />
      ) : null}
    </ThreadCard>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  segmentedWrap: {
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  segmented: {
    flexDirection: "row",
    borderRadius: mobileRadius.input,
    padding: 3,
    gap: 3,
  },
  segmentButton: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 7,
    borderRadius: mobileRadius.input - 2,
  },
  segmentLabel: {
    ...typeScale.secondary,
    fontWeight: "600",
  },
  row: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 4,
  },
  rowHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  botRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
  },
  botDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  botName: {
    ...typeScale.secondary,
    fontWeight: "600",
    flex: 1,
  },
  rowTitle: {
    ...typeScale.body,
  },
  meta: {
    ...typeScale.caption,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
  },
  headerAction: {
    ...typeScale.body,
    fontWeight: "500",
  },
  detailBody: {
    paddingTop: 14,
    gap: 12,
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  userBubble: {
    alignSelf: "flex-end",
    maxWidth: "82%",
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: mobileRadius.group,
  },
  botContext: {
    borderLeftWidth: 2,
    paddingLeft: 10,
  },
  prose: {
    ...typeScale.body,
  },
  detailText: {
    ...typeScale.secondary,
  },
});
