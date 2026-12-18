import { i18n } from "@lingui/core";
import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type {
  DevTaskDetail,
  LoginFieldInput,
  ThreadMessage,
  ThreadSnapshot,
} from "@rakazo/contracts";
import {
  canRetryRun,
  isRunWaitingOnUser,
  isRunWorking,
  isThreadSnapshotEvent,
  needsThreadSnapshotAfterEvent,
  newClientId,
  normalizeRunError,
  reduceThreadSnapshot,
  runErrorOffersRetry,
  runThreadSubscription,
} from "@rakazo/core";
import { translateRunError } from "@rakazo/i18n/run-error";
import {
  Badge,
  BotAvatar,
  Button,
  Disclosure,
  Empty,
  EmptyHeader,
  EmptyTitle,
  FormActions,
  Spinner,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import { ArrowUp, RotateCw, Square, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AskCard } from "../../components/messages/AskCard";
import { SubagentCard } from "../../components/messages/SubagentCard";
import {
  ThinkingDisclosure,
  ToolActivityDisclosure,
  ToolSteps,
} from "../../components/messages/ToolActivityDisclosure";
import { ToolQuestionCard } from "../../components/messages/ToolQuestionCard";
import { Notice } from "../../components/Notice";
import { toolStepCount } from "../../lib/chat/tool-activity-view";
import {
  beginComposerDraftSubmission,
  keepComposerRetryNonce,
  readComposerDraft,
  readComposerRetryNonce,
  settleComposerDraftSubmission,
  subscribeComposerDraftAccepted,
  writeComposerDraft,
} from "../../lib/composer/composer-draft";
import { useQueryUserId, useSave, useSpaceQueries } from "../../lib/query/query";
import { threadRunError } from "../../lib/query/thread-events";
import { errorText } from "../../lib/query/user-error";
import { useProjectLabels } from "./project-labels";

export function TaskThreadPane({
  task,
  modelLabel,
  refreshToken,
  activeOnNarrow = true,
  className = "flex",
  onTaskUpdated,
}: {
  task: DevTaskDetail;
  modelLabel: string;
  refreshToken: number;
  activeOnNarrow?: boolean;
  className?: string;
  onTaskUpdated: () => void;
}) {
  const { t } = useLingui();
  const labels = useProjectLabels();
  const queries = useSpaceQueries();
  const viewerUserId = useQueryUserId() ?? task.ownerUserId;
  const [snapshot, setSnapshot] = useState<ThreadSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dismissedRunErrorIds, setDismissedRunErrorIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const draftKey = `devTask:${task.spaceId}:${task.ownerUserId}:${task.threadId}`;
  const [draft, setDraft] = useState(() => readComposerDraft(draftKey));

  useEffect(
    () =>
      subscribeComposerDraftAccepted(draftKey, (text) => {
        setDraft((current) => (current === text ? "" : current));
      }),
    [draftKey],
  );

  const snapshotRef = useRef<ThreadSnapshot | null>(null);
  const activeControllerRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

  const loadSnapshot = useCallback(
    async (signal?: AbortSignal) => {
      const effectiveSignal = signal ?? activeControllerRef.current?.signal;
      try {
        const next = await queries.threads.get.call(
          { devTaskId: task.id },
          effectiveSignal ? { signal: effectiveSignal } : undefined,
        );
        if (effectiveSignal?.aborted) return null;
        if (snapshotRef.current && next.cursor < snapshotRef.current.cursor) {
          return snapshotRef.current;
        }
        snapshotRef.current = next;
        setSnapshot(next);
        setLoadError(null);
        return next;
      } catch (error) {
        if (effectiveSignal?.aborted) return null;
        setLoadError(errorText(error, t`Could not load task conversation`));
        return null;
      } finally {
        if (!effectiveSignal?.aborted) setLoading(false);
      }
    },
    [queries, task.id, t],
  );

  useEffect(() => {
    setLoading(true);
    setLoadError(null);
    snapshotRef.current = null;
    setSnapshot(null);
    setDismissedRunErrorIds(new Set());
    const controller = new AbortController();
    activeControllerRef.current = controller;
    void runThreadSubscription({
      signal: controller.signal,
      loadInitial: () => loadSnapshot(controller.signal),
      loadHead: () =>
        queries.threads.head.call({ devTaskId: task.id }, { signal: controller.signal }),
      refresh: () => loadSnapshot(controller.signal),
      currentSnapshot: () => snapshotRef.current,
      subscribe: (cursor, signal) =>
        queries.threads.subscribe.call({ devTaskId: task.id, cursor }, { signal }),
      applyEvent: (event) => {
        if (isThreadSnapshotEvent(event)) {
          const reduced = reduceThreadSnapshot(snapshotRef.current, event);
          if (reduced) {
            snapshotRef.current = reduced;
            setSnapshot(reduced);
          }
        }
      },
      onEvent: (event) => {
        if (needsThreadSnapshotAfterEvent(event)) {
          void loadSnapshot(controller.signal);
          onTaskUpdated();
        }
      },
    });
    return () => {
      controller.abort();
      if (activeControllerRef.current === controller) {
        activeControllerRef.current = null;
      }
    };
  }, [task.id, queries, loadSnapshot, onTaskUpdated]);

  useEffect(() => {
    if (refreshToken > 0) {
      void loadSnapshot();
    }
  }, [refreshToken, loadSnapshot]);

  const send = useSave({
    save: async (text: string, client) => {
      const clientNonce = readComposerRetryNonce(draftKey) ?? newClientId();
      const submission = beginComposerDraftSubmission(draftKey, text);
      try {
        await client.threads.send({
          devTaskId: task.id,
          text: text.trim(),
          expectedThreadId: task.threadId,
          clientNonce,
        });
      } catch (error) {
        settleComposerDraftSubmission(draftKey, submission, false);
        keepComposerRetryNonce(draftKey, submission, clientNonce);
        throw error;
      }
      settleComposerDraftSubmission(draftKey, submission, true);
      await loadSnapshot();
      onTaskUpdated();
    },
    failed: t`Could not send message`,
  });

  const stop = useSave({
    save: async (_: undefined, client) => {
      await client.threads.stop({ devTaskId: task.id });
      await loadSnapshot();
      onTaskUpdated();
    },
    failed: t`Could not stop run`,
  });

  const retryRun = useSave({
    save: async (runId: string, client) => {
      await client.threads.retry({ devTaskId: task.id, runId });
      setDismissedRunErrorIds((current) => new Set(current).add(runId));
      await loadSnapshot();
      onTaskUpdated();
    },
    failed: t`Could not try again`,
  });

  const handleStopHelper = async (messageId: string) => {
    try {
      await queries.threads.stopHelper.call({ devTaskId: task.id, messageId });
      await loadSnapshot();
      onTaskUpdated();
    } catch (error) {
      toast.error(errorText(error, t`Could not stop helper`));
    }
  };

  const activeRun = snapshot?.run ?? null;
  const working = Boolean(activeRun && isRunWorking(activeRun.status));
  const waitingOnUser = Boolean(activeRun && isRunWaitingOnUser(activeRun.status));
  const messages = snapshot?.messages ?? [];

  const runError = threadRunError(snapshot, dismissedRunErrorIds);
  const normalizedRunError = runError
    ? normalizeRunError(runError, translateRunError, i18n.locale || "en")
    : null;
  const retryableRunId =
    activeRun?.id &&
    runError &&
    canRetryRun(activeRun, viewerUserId) &&
    (!normalizedRunError || runErrorOffersRetry(normalizedRunError))
      ? activeRun.id
      : null;

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length]);

  const handleAnswer = async (
    runId: string,
    messageId: string,
    answer: string,
    extra?: {
      fields?: LoginFieldInput[];
      remember?: false;
      dismiss?: true;
    },
  ) => {
    await queries.threads.answer.call({
      devTaskId: task.id,
      expectedThreadId: task.threadId,
      runId,
      messageId,
      answer,
      ...extra,
    });
    await loadSnapshot();
    onTaskUpdated();
  };

  return (
    <section
      aria-label={t`Task conversation`}
      data-pane="chat"
      data-pane-active={activeOnNarrow ? "true" : "false"}
      className={`${className} min-h-0 min-w-0 flex-1 flex-col border-e border-border bg-background`}
    >
      <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <BotAvatar color={task.bot.color} avatarSet={task.bot.avatarSet} size={32} />
          <div className="min-w-0">
            <p className="truncate text-body font-medium text-foreground">{task.title}</p>
            <div className="flex flex-wrap items-center gap-x-2 text-caption text-muted-foreground">
              <span className="truncate">{task.bot.name}</span>
              <span className="truncate">{modelLabel}</span>
              <span className="truncate font-mono">{task.baseRef}</span>
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Badge variant="secondary">{labels.taskStatusLabel(task.status)}</Badge>
          {working ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={stop.pending}
              onClick={() => stop.run(undefined)}
            >
              <Square className="size-3.5" data-icon="inline-start" />
              <Trans>Stop</Trans>
            </Button>
          ) : null}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {loading ? (
          <div className="flex h-full items-center justify-center">
            <Spinner />
          </div>
        ) : loadError ? (
          <Notice tone="error">{loadError}</Notice>
        ) : messages.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                <Trans>Start this task</Trans>
              </EmptyTitle>
            </EmptyHeader>
            <p className="text-body-sm text-muted-foreground">
              <Trans>Ask {task.bot.name} to inspect the repository and draft a plan.</Trans>
            </p>
          </Empty>
        ) : (
          <div className="space-y-4">
            {messages.map((message) => {
              const isLiveMessage =
                working &&
                (message.id.startsWith("progress:") ||
                  (Boolean(activeRun?.id) && message.runId === activeRun?.id));
              return (
                <TaskMessageRow
                  key={message.id}
                  taskId={task.id}
                  message={message}
                  isLive={isLiveMessage}
                  botColor={task.bot.color}
                  botAvatarSet={task.bot.avatarSet}
                  onAnswer={handleAnswer}
                  onToolQuestionAnswered={() => {
                    void loadSnapshot();
                    onTaskUpdated();
                  }}
                  onStopHelper={handleStopHelper}
                />
              );
            })}
            {working ? (
              <div className="flex items-center gap-2 text-body-sm text-muted-foreground">
                <Spinner className="size-3.5" />
                <Trans>{task.bot.name} is working...</Trans>
              </div>
            ) : waitingOnUser ? (
              <div className="text-body-sm text-muted-foreground">
                <Trans>Waiting for your reply.</Trans>
              </div>
            ) : null}
            <div ref={endRef} />
          </div>
        )}
      </div>

      <form
        className="border-t border-border p-3"
        onSubmit={(event) => {
          event.preventDefault();
          const trimmed = draft.trim();
          if (!trimmed || send.pending) return;
          send.run(draft);
        }}
      >
        {runError ? (
          <div data-testid="task-run-error" className="mb-3 space-y-2">
            <Notice tone="error">
              <span>{normalizedRunError?.summary ?? runError}</span>
            </Notice>
            {normalizedRunError?.details ? (
              <Disclosure key={runError} summary={t`Details`}>
                <pre className="mt-2 whitespace-pre-wrap break-words text-label text-muted-foreground">
                  {normalizedRunError.details}
                </pre>
              </Disclosure>
            ) : null}
            <FormActions>
              {activeRun?.id ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t`Dismiss error`}
                  onClick={() =>
                    setDismissedRunErrorIds((current) => new Set(current).add(activeRun.id))
                  }
                >
                  <X className="size-3.5" data-icon="inline-start" aria-hidden="true" />
                  <Trans>Dismiss</Trans>
                </Button>
              ) : null}
              {retryableRunId ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={retryRun.pending || send.pending}
                  onClick={() => retryRun.run(retryableRunId)}
                >
                  <RotateCw className="size-3.5" data-icon="inline-start" aria-hidden="true" />
                  <Trans>Try again</Trans>
                </Button>
              ) : null}
            </FormActions>
          </div>
        ) : null}

        <div className="flex items-end gap-2">
          <Textarea
            aria-label={t`Message for ${task.title}`}
            rows={2}
            value={draft}
            onChange={(event) => {
              writeComposerDraft(draftKey, event.target.value);
              setDraft(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                const trimmed = draft.trim();
                if (trimmed && !send.pending) send.run(draft);
              }
            }}
            placeholder={t`Ask ${task.bot.name} to plan, revise, or implement...`}
            className="min-w-0 flex-1 resize-none"
          />
          <Button
            type="submit"
            size="icon"
            aria-label={t`Send message`}
            disabled={send.pending || !draft.trim()}
          >
            <ArrowUp className="size-4" />
          </Button>
        </div>
      </form>
    </section>
  );
}

function TaskMessageRow({
  taskId,
  message,
  isLive,
  botColor,
  botAvatarSet,
  onAnswer,
  onToolQuestionAnswered,
  onStopHelper,
}: {
  taskId: string;
  message: ThreadMessage;
  isLive: boolean;
  botColor: string;
  botAvatarSet: DevTaskDetail["bot"]["avatarSet"];
  onAnswer: (
    runId: string,
    messageId: string,
    answer: string,
    extra?: {
      fields?: LoginFieldInput[];
      remember?: false;
      dismiss?: true;
    },
  ) => Promise<void>;
  onToolQuestionAnswered: () => void;
  onStopHelper: (messageId: string) => Promise<void>;
}) {
  const isUser = message.role === "user";
  return (
    <div className={isUser ? "flex justify-end" : "flex items-start gap-2.5"}>
      {!isUser ? <BotAvatar color={botColor} avatarSet={botAvatarSet} size={24} /> : null}
      <div
        className={
          isUser
            ? "max-w-[85%] rounded-xl bg-muted px-3.5 py-2.5 text-body text-foreground"
            : "min-w-0 flex-1 space-y-2 text-body text-foreground"
        }
      >
        {message.blocks.map((block, index) => {
          if (block.kind === "text") {
            return (
              <div key={`${message.id}-text-${index}`} className="prose-sm break-words">
                <ChatMarkdown>{block.text}</ChatMarkdown>
              </div>
            );
          }
          if (block.kind === "progress") {
            return (
              <div key={`${message.id}-progress-${index}`} className="prose-sm break-words">
                <ChatMarkdown streaming>{block.text}</ChatMarkdown>
              </div>
            );
          }
          if (block.kind === "thinking") {
            return (
              <ThinkingDisclosure
                key={`${message.id}-thinking-${index}`}
                text={block.text}
                live={isLive && index === message.blocks.length - 1}
              />
            );
          }
          if (block.kind === "steps") {
            return (
              <ToolActivityDisclosure
                key={`${message.id}-steps-${index}`}
                live={isLive}
                stepCount={toolStepCount(block.steps)}
                durationMs={block.durationMs}
              >
                <ToolSteps
                  steps={block.steps}
                  currentIndex={isLive ? block.steps.length - 1 : undefined}
                />
              </ToolActivityDisclosure>
            );
          }
          if (block.kind === "subagent") {
            return (
              <SubagentCard
                key={`${message.id}-subagent-${block.agentId}`}
                block={block}
                onStop={
                  block.status === "running" && !message.id.startsWith("subagent:")
                    ? () => onStopHelper(message.id)
                    : undefined
                }
              />
            );
          }
          if (block.kind === "ask") {
            return (
              <AskCard
                key={`${message.id}-ask-${index}`}
                block={block}
                canAnswer={block.status === "pending"}
                canDismiss={block.status === "pending"}
                onAnswer={(answer, fields, remember) =>
                  onAnswer(message.runId ?? "", message.id, answer, {
                    ...(fields ? { fields } : {}),
                    ...(remember === false ? { remember: false } : {}),
                  })
                }
                onDismiss={() => onAnswer(message.runId ?? "", message.id, "", { dismiss: true })}
              />
            );
          }
          if (block.kind === "tool_question") {
            return (
              <ToolQuestionCard
                key={`${message.id}-tool-question-${index}`}
                block={block}
                messageId={message.id}
                target={{ devTaskId: taskId }}
                canAnswer={block.status === "pending"}
                onAnswered={onToolQuestionAnswered}
              />
            );
          }
          return null;
        })}
      </div>
    </div>
  );
}
