import { Trans, useLingui } from "@lingui/react/macro";
import type {
  CardAnswer,
  DashboardCardItem,
  DashboardCardStatus,
  LoginFieldInput,
  MessageBlock,
  ThreadMessage,
} from "@rakazo/contracts";
import {
  dashboardMessagePlainText,
  dashboardThreadTarget,
  followStream,
  formatDashboardCardAge,
  nextDashboardCardId,
} from "@rakazo/core";
import { dashboardKindLabel, dashboardTriggerLabel } from "@rakazo/i18n/workspace-apps";
import {
  BotAvatar,
  Button,
  buttonVariants,
  cn,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  OptionSelect,
  SectionHeading,
  Spinner,
  ToggleGroup,
  ToggleGroupItem,
  toast,
  WorkspaceAppIllustration,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, ChevronLeft } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { AskCard } from "../../components/messages/AskCard";
import { LazyOutgoingDraftCard } from "../../components/messages/LazyOutgoingDraftCard";
import { ToolQuestionCard } from "../../components/messages/ToolQuestionCard";
import { Notice } from "../../components/Notice";
import { WindowChrome } from "../../components/WindowChrome";
import { desktopBridge } from "../../lib/platform/desktop";
import { useSpaceQueries } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorText } from "../../lib/query/user-error";
import { useAppRail } from "../shell/app-rail";
import { AppConnectCard, ChoiceCard, McpApprovalCard } from "../shell/chat/message-cards";

function chatHref(item: DashboardCardItem): string {
  return item.groupId ? `/app/g/${item.groupId}` : `/app/${item.botId}`;
}

export function DashboardPage() {
  const { t } = useLingui();
  const rail = useAppRail();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();

  const [status, setStatus] = useState<DashboardCardStatus>("pending");
  const [pickedBot, setPickedBot] = useState<{ value: string; label: string } | null>(null);
  const botIdFilter = pickedBot?.value ?? "all";
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);

  const listInput = useMemo(
    () => ({
      status,
      ...(botIdFilter !== "all" ? { botId: botIdFilter } : {}),
    }),
    [status, botIdFilter],
  );

  const dashboardQuery = useQuery({
    ...queries.dashboard.list.queryOptions({ input: listInput }),
    refetchOnWindowFocus: "always",
  });

  const items = dashboardQuery.data?.items ?? [];
  const pendingCount = dashboardQuery.data?.pendingCount ?? 0;

  // Built from the server's unfiltered bot list for this status so switching bots stays one click.
  // The picked bot stays listed after the server drops it, so the filter never shows its raw id.
  const botOptions = useMemo(() => {
    const bots = (dashboardQuery.data?.bots ?? []).map((bot) => ({
      value: bot.id,
      label: bot.name,
    }));
    if (pickedBot && !bots.some((bot) => bot.value === pickedBot.value)) bots.push(pickedBot);
    return [{ value: "all", label: t`All bots` }, ...bots];
  }, [dashboardQuery.data?.bots, pickedBot, t]);

  const pickBot = (value: string) => {
    setPickedBot(value === "all" ? null : (botOptions.find((bot) => bot.value === value) ?? null));
    setSelectedId(null);
  };

  const selectedItem = useMemo(() => {
    if (items.length === 0) return null;
    if (selectedId) {
      const match = items.find((item) => item.id === selectedId);
      if (match) return match;
    }
    return items[0] ?? null;
  }, [items, selectedId]);

  const refresh = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: queries.dashboard.list.key() });
  }, [queryClient, queries.dashboard.list]);

  useEffect(() => {
    if (dashboardQuery.isPending) return;
    return followStream(
      (signal) => queries.notifications.subscribe.call(undefined, { signal }),
      (frame) => {
        if (frame.type === "runs") {
          void refresh();
        }
      },
    );
  }, [queries.notifications.subscribe, dashboardQuery.isPending, refresh]);

  const handleAnswered = useCallback(
    async (answeredId: string) => {
      const nextId = nextDashboardCardId(items, answeredId);
      setSelectedId(nextId);
      if (!nextId) setMobileDetailOpen(false);
      await refresh();
    },
    [items, refresh],
  );

  const showBotFilter = botOptions.length > 2 || botIdFilter !== "all";
  const renderStatusToggle = (className?: string) => (
    <ToggleGroup
      variant="segmented"
      size="sm"
      spacing={1}
      value={[status]}
      onValueChange={(next) => {
        const value = next[0];
        if (value === "pending" || value === "resolved") {
          setStatus(value);
          setSelectedId(null);
          setMobileDetailOpen(false);
        }
      }}
      className={cn("grid grid-cols-2", className)}
    >
      <ToggleGroupItem value="pending">
        {pendingCount > 0 ? t`Pending (${pendingCount})` : t`Pending`}
      </ToggleGroupItem>
      <ToggleGroupItem value="resolved">
        <Trans>Resolved</Trans>
      </ToggleGroupItem>
    </ToggleGroup>
  );

  const showSplit = !dashboardQuery.isPending && !dashboardQuery.isError && items.length > 0;

  return (
    <div
      data-testid="dashboard-page"
      className="flex h-dvh min-w-0 flex-col overflow-hidden bg-background text-foreground"
    >
      {showSplit ? (
        <>
          {!rail ? <WindowChrome /> : null}
          <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[320px_minmax(0,1fr)]">
            {/* Left queue pane */}
            <section
              aria-label={t`Approval queue`}
              className={cn(
                "flex min-h-0 flex-col border-e border-border bg-sidebar",
                mobileDetailOpen ? "hidden md:flex" : "flex",
              )}
            >
              <header className="flex flex-col gap-2 border-b border-border px-3 py-3">
                <div
                  className={cn("flex items-center gap-2", rail && !showBotFilter && "md:hidden")}
                >
                  <Link
                    to="/app"
                    className={cn(
                      buttonVariants({ variant: "ghost", size: "icon-sm" }),
                      rail && "md:hidden",
                    )}
                    aria-label={t`Back to chats`}
                  >
                    <ChevronLeft className="size-4" />
                  </Link>
                  {showBotFilter ? (
                    <div className="min-w-0 flex-1">
                      <OptionSelect
                        aria-label={t`Filter by bot`}
                        size="sm"
                        value={botIdFilter}
                        onValueChange={pickBot}
                        options={botOptions}
                      />
                    </div>
                  ) : (
                    <SectionHeading variant="heading">
                      <Trans>Dashboard</Trans>
                    </SectionHeading>
                  )}
                </div>
                {renderStatusToggle("w-full")}
              </header>

              <div className="min-h-0 flex-1 overflow-y-auto p-2">
                <ul className="flex flex-col gap-1" aria-label={t`Cards`}>
                  {items.map((item) => {
                    const active = selectedItem?.id === item.id;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          aria-current={active ? "true" : undefined}
                          data-testid={`dashboard-item-${item.id}`}
                          onClick={() => {
                            setSelectedId(item.id);
                            setMobileDetailOpen(true);
                          }}
                          className={cn(
                            "flex w-full flex-col gap-1 rounded-lg px-3 py-2.5 text-start transition-colors",
                            active
                              ? "bg-accent text-accent-foreground"
                              : "hover:bg-accent/50 text-foreground",
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="flex min-w-0 items-center gap-2 text-body font-medium">
                              <BotAvatar
                                identity={item.botId}
                                color={item.botAvatarColor}
                                size={18}
                              />
                              <span className="truncate">{item.botName}</span>
                            </span>
                            <span className="shrink-0 text-meta text-muted-foreground">
                              {formatDashboardCardAge(item.createdAt)}
                            </span>
                          </div>
                          <p className="line-clamp-2 text-body text-foreground">{item.title}</p>
                          <div className="flex items-center gap-1.5 text-meta text-muted-foreground">
                            <span>{dashboardTriggerLabel(item.trigger)}</span>
                            <span aria-hidden="true">/</span>
                            <span>{dashboardKindLabel(item.kind)}</span>
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            </section>

            {/* Right context + live card pane */}
            <section
              aria-label={t`Card context`}
              className={cn(
                "flex min-h-0 min-w-0 flex-col bg-background",
                mobileDetailOpen ? "flex" : "hidden md:flex",
              )}
            >
              {selectedItem ? (
                <DashboardDetailPane
                  key={selectedItem.id}
                  item={selectedItem}
                  onBack={() => setMobileDetailOpen(false)}
                  onAnswered={() => handleAnswered(selectedItem.id)}
                />
              ) : null}
            </section>
          </div>
        </>
      ) : (
        <>
          <header className="app-drag flex flex-wrap items-center gap-2 border-b border-border px-3 py-3 sm:gap-3 sm:px-4">
            {desktopBridge() ? <WindowChrome besideRail={rail} /> : null}
            <div className="flex min-w-fit flex-1 items-center gap-1">
              <Link
                to="/app"
                className={cn(
                  buttonVariants({ variant: "ghost", size: "icon" }),
                  "app-no-drag text-muted-foreground",
                  rail && "md:hidden",
                )}
                aria-label={t`Back to chats`}
              >
                <ChevronLeft className="size-4" />
              </Link>
              <SectionHeading as="h2" variant="title">
                <Trans>Dashboard</Trans>
              </SectionHeading>
            </div>
            <div className="app-no-drag flex items-center gap-2">
              {showBotFilter ? (
                <div className="w-44">
                  <OptionSelect
                    aria-label={t`Filter by bot`}
                    size="sm"
                    value={botIdFilter}
                    onValueChange={pickBot}
                    options={botOptions}
                  />
                </div>
              ) : null}
              {renderStatusToggle()}
            </div>
          </header>

          <main className="flex min-h-0 flex-1 items-center justify-center p-6">
            {dashboardQuery.isPending ? (
              <Spinner />
            ) : dashboardQuery.isError ? (
              <Notice tone="error">
                <Trans>Could not load cards right now.</Trans>
              </Notice>
            ) : (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia>
                    <WorkspaceAppIllustration app="dashboard" />
                  </EmptyMedia>
                  <EmptyTitle>
                    {status === "pending" ? t`All caught up` : t`No resolved cards yet`}
                  </EmptyTitle>
                  <EmptyDescription>
                    {status === "pending"
                      ? botIdFilter !== "all"
                        ? t`No pending cards from this bot.`
                        : t`Nothing waiting on you. Bot approvals and questions will land here.`
                      : botIdFilter !== "all"
                        ? t`No resolved cards from this bot yet.`
                        : t`Cards you approve, answer, or dismiss will show up here.`}
                  </EmptyDescription>
                </EmptyHeader>
                {botIdFilter !== "all" ? (
                  <EmptyContent>
                    <Button variant="secondary" onClick={() => setPickedBot(null)}>
                      <Trans>Show all bots</Trans>
                    </Button>
                  </EmptyContent>
                ) : null}
              </Empty>
            )}
          </main>
        </>
      )}
    </div>
  );
}

function DashboardDetailPane({
  item,
  onBack,
  onAnswered,
}: {
  item: DashboardCardItem;
  onBack: () => void;
  onAnswered: () => Promise<void>;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const rpc = useSpaceRpc();

  const target = useMemo(() => dashboardThreadTarget(item), [item]);
  const [earlierMessages, setEarlierMessages] = useState<ThreadMessage[]>([]);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [nextCursor, setNextCursor] = useState<number | null | undefined>(undefined);
  const [dismissing, setDismissing] = useState(false);

  const contextQuery = useQuery({
    ...queries.threads.messages.queryOptions({
      input: {
        ...target,
        around: { messageId: item.messageId },
      },
    }),
  });

  const allMessages = useMemo(() => {
    const pageMessages = contextQuery.data?.messages ?? [];
    const byId = new Map<string, ThreadMessage>();
    for (const msg of [...earlierMessages, ...pageMessages]) {
      if (msg.seq <= item.seq) byId.set(msg.id, msg);
    }
    return [...byId.values()].sort((a, b) => a.seq - b.seq);
  }, [earlierMessages, contextQuery.data?.messages, item.seq]);

  const olderCursor =
    nextCursor !== undefined ? nextCursor : (contextQuery.data?.olderCursor ?? null);
  const canLoadEarlier = olderCursor !== null;

  const loadEarlier = async () => {
    if (olderCursor === null || loadingEarlier) return;
    setLoadingEarlier(true);
    try {
      const page = await rpc.threads.messages({ ...target, before: olderCursor });
      setEarlierMessages((prev) => [...page.messages, ...prev]);
      setNextCursor(page.olderCursor);
    } finally {
      setLoadingEarlier(false);
    }
  };

  // Preceding messages before the card's own message; keep a compact window initially, then show
  // every earlier page the user explicitly loads.
  const precedingMessages = useMemo(() => {
    const before = allMessages.filter((msg) => msg.id !== item.messageId);
    return earlierMessages.length > 0 ? before : before.slice(-8);
  }, [allMessages, earlierMessages.length, item.messageId]);
  const cardMessage = useMemo(
    () => allMessages.find((msg) => msg.id === item.messageId),
    [allMessages, item.messageId],
  );
  const cardProse = cardMessage ? dashboardMessagePlainText(cardMessage) : "";

  const answerAsk = async (
    answer: CardAnswer["answer"],
    fields?: LoginFieldInput[],
    remember?: false,
    dismiss?: true,
  ) => {
    if (!item.runId) return;
    const askBlock = item.block.kind === "ask" ? item.block : null;
    await rpc.threads.answer({
      ...target,
      runId: item.runId,
      messageId: item.messageId,
      ...(askBlock?.approvalEffectId ? { approvalEffectId: askBlock.approvalEffectId } : {}),
      answer,
      ...(fields ? { fields } : {}),
      ...(remember === false ? { remember } : {}),
      ...(dismiss ? { dismiss } : {}),
    });
    await onAnswered();
  };

  const dismissCard = async () => {
    if (dismissing) return;
    setDismissing(true);
    try {
      await rpc.dashboard.dismiss({
        messageId: item.messageId,
        blockIndex: item.blockIndex,
      });
      await onAnswered();
    } catch (err) {
      toast.error(errorText(err, t`Could not dismiss this card`));
    } finally {
      setDismissing(false);
    }
  };

  return (
    <>
      <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <Button
            variant="ghost"
            size="icon-sm"
            className="md:hidden"
            onClick={onBack}
            aria-label={t`Back to list`}
          >
            <ChevronLeft className="size-4" />
          </Button>
          <BotAvatar identity={item.botId} color={item.botAvatarColor} size={24} />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate text-body font-semibold text-foreground">
                {item.groupName ?? item.botName}
              </span>
              <span className="shrink-0 text-meta text-muted-foreground">
                {dashboardTriggerLabel(item.trigger)}
              </span>
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {item.status === "pending" ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={dismissing}
              onClick={() => void dismissCard()}
            >
              {dismissing ? <Spinner className="size-3.5" /> : null}
              <Trans>Dismiss</Trans>
            </Button>
          ) : null}
          <Link
            to={chatHref(item)}
            aria-label={t`Open chat`}
            className={buttonVariants({ variant: "ghost", size: "sm" })}
          >
            <Trans>Chat</Trans>
            <ArrowUpRight className="size-3.5" />
          </Link>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 md:px-8">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
          {canLoadEarlier ? (
            <div className="flex justify-center">
              <Button
                variant="outline"
                size="sm"
                disabled={loadingEarlier}
                onClick={() => void loadEarlier()}
              >
                {loadingEarlier ? <Spinner className="size-3.5" /> : null}
                <Trans>Load earlier messages</Trans>
              </Button>
            </div>
          ) : null}

          {contextQuery.isPending ? (
            <div className="flex h-24 items-center justify-center">
              <Spinner />
            </div>
          ) : (
            <>
              {precedingMessages.map((msg) => {
                const text = dashboardMessagePlainText(msg);
                if (!text) return null;
                if (msg.role === "user") {
                  return (
                    <div key={msg.id} className="flex justify-end">
                      <div className="max-w-[80%] rounded-2xl bg-secondary px-3.5 py-2 text-body whitespace-pre-wrap text-foreground">
                        {text}
                      </div>
                    </div>
                  );
                }
                return (
                  <div
                    key={msg.id}
                    className="border-s-2 border-border ps-3 text-body whitespace-pre-wrap text-muted-foreground"
                  >
                    {text}
                  </div>
                );
              })}

              {cardProse ? (
                <div className="text-body leading-relaxed whitespace-pre-wrap text-foreground">
                  {cardProse}
                </div>
              ) : null}
            </>
          )}

          {/* Active interactive card */}
          <div data-testid="dashboard-active-card">
            <DashboardCardRenderer
              item={item}
              target={target}
              onAnswerAsk={answerAsk}
              onDone={onAnswered}
              rpc={rpc}
            />
          </div>
        </div>
      </div>
    </>
  );
}

function DashboardCardRenderer({
  item,
  target,
  onAnswerAsk,
  onDone,
  rpc,
}: {
  item: DashboardCardItem;
  target: { botId: string } | { groupId: string };
  onAnswerAsk: (
    answer: CardAnswer["answer"],
    fields?: LoginFieldInput[],
    remember?: false,
    dismiss?: true,
  ) => Promise<void>;
  onDone: () => Promise<void>;
  rpc: ReturnType<typeof useSpaceRpc>;
}) {
  const block: MessageBlock = item.block;
  switch (block.kind) {
    case "ask":
      if (block.outgoingDraft) {
        return (
          <LazyOutgoingDraftCard
            block={block}
            canAnswer={item.canAnswer && Boolean(item.runId)}
            onAnswer={(answer) => onAnswerAsk(answer)}
          />
        );
      }
      return (
        <AskCard
          block={block}
          canAnswer={item.canAnswer}
          canDismiss={item.canAnswer}
          rpc={rpc}
          onAnswer={(text, fields, remember) => onAnswerAsk(text, fields, remember)}
          onDismiss={() => onAnswerAsk("", undefined, undefined, true)}
        />
      );
    case "choice":
      return <ChoiceCard botId={item.botId} block={block} onBotChanged={onDone} />;
    case "mcp_approval":
      return (
        <McpApprovalCard
          botId={item.botId}
          threadId={item.threadId}
          messageId={item.messageId}
          block={block}
          onDone={onDone}
        />
      );
    case "app_connect":
      return (
        <AppConnectCard
          botId={item.botId}
          threadId={item.threadId}
          messageId={item.messageId}
          block={block}
          onDone={onDone}
        />
      );
    case "tool_question":
      return (
        <ToolQuestionCard
          block={block}
          messageId={item.messageId}
          target={target}
          canAnswer={item.canAnswer}
          onDone={onDone}
        />
      );
    default:
      return null;
  }
}
