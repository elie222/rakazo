import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type {
  DevTaskDetail,
  LoginFieldInput,
  ThreadMessage,
  ThreadSnapshot,
} from "@rakazo/contracts";
import {
  isRunWorking,
  isThreadSnapshotEvent,
  needsThreadSnapshotAfterEvent,
  newClientId,
  reduceThreadSnapshot,
  runThreadSubscription,
} from "@rakazo/core";
import {
  Badge,
  BotAvatar,
  Button,
  Empty,
  EmptyHeader,
  EmptyTitle,
  Spinner,
  Textarea,
} from "@rakazo/ui-web";
import { ArrowUp, Square } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AskCard } from "../../components/messages/AskCard";
import { SubagentCard } from "../../components/messages/SubagentCard";
import {
  ToolActivityDisclosure,
  ToolSteps,
} from "../../components/messages/ToolActivityDisclosure";
import { Notice } from "../../components/Notice";
import {
  beginComposerDraftSubmission,
  keepComposerRetryNonce,
  readComposerDraft,
  readComposerRetryNonce,
  settleComposerDraftSubmission,
  subscribeComposerDraftAccepted,
  writeComposerDraft,
} from "../../lib/composer/composer-draft";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";

export function TaskThreadPane({
  task,
  onTaskUpdated,
}: {
  task: DevTaskDetail;
  onTaskUpdated: () => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [snapshot, setSnapshot] = useState<ThreadSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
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

  const endRef = useRef<HTMLDivElement | null>(null);

  const loadSnapshot = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const next = await queries.threads.get.call({ devTaskId: task.id }, { signal });
        if (signal?.aborted) return null;
        if (next.cursor < (snapshotRef.current?.cursor ?? 0)) return snapshotRef.current;
        snapshotRef.current = next;
        setSnapshot(next);
        setLoadError(null);
        return next;
      } catch (error) {
        if (signal?.aborted) return null;
        setLoadError(errorText(error, t`Could not load task conversation`));
        return null;
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [queries, task.id, t],
  );

  useEffect(() => {
    setLoading(true);
    setLoadError(null);
    snapshotRef.current = null;
    setSnapshot(null);
    const controller = new AbortController();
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
    };
  }, [task.id, queries, loadSnapshot, onTaskUpdated]);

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
    },
    failed: t`Could not stop run`,
  });

  const activeRun = snapshot?.run;
  const working = Boolean(activeRun && isRunWorking(activeRun.status));
  const messages = snapshot?.messages ?? [];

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
      className="flex min-h-0 min-w-0 flex-1 flex-col border-e border-border bg-background"
    >
      <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <BotAvatar color={task.bot.color} avatarSet={task.bot.avatarSet} size={32} />
          <div className="min-w-0">
            <p className="truncate text-body font-medium text-foreground">{task.title}</p>
            <div className="flex flex-wrap items-center gap-x-2 text-caption text-muted-foreground">
              <span className="truncate">{task.bot.name}</span>
              <span className="truncate">
                {task.effectiveModel.modelId
                  ? `${task.effectiveModel.provider ?? ""}/${task.effectiveModel.modelId}`
                  : t`Default model`}
              </span>
              <span className="truncate font-mono">
                {task.baseRef} @ {task.baseCommit.slice(0, 7)}
              </span>
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Badge variant="secondary">{task.status}</Badge>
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
              <Trans>
                Ask {task.bot.name} to inspect the repository and draft a plan. Messages stay
                isolated to this task.
              </Trans>
            </p>
          </Empty>
        ) : (
          <div className="space-y-4">
            {messages.map((message) => (
              <TaskMessageRow
                key={message.id}
                message={message}
                botColor={task.bot.color}
                botAvatarSet={task.bot.avatarSet}
                onAnswer={handleAnswer}
                onStopHelper={async (messageId) => {
                  await queries.threads.stopHelper.call({ devTaskId: task.id, messageId });
                  await loadSnapshot();
                }}
              />
            ))}
            {working ? (
              <div className="flex items-center gap-2 text-body-sm text-muted-foreground">
                <Spinner className="size-3.5" />
                <Trans>{task.bot.name} is working...</Trans>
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
  message,
  botColor,
  botAvatarSet,
  onAnswer,
  onStopHelper,
}: {
  message: ThreadMessage;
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
          if (block.kind === "steps") {
            return (
              <ToolActivityDisclosure
                key={`${message.id}-steps-${index}`}
                live={false}
                stepCount={block.steps.length}
                durationMs={block.durationMs}
              >
                <ToolSteps steps={block.steps} />
              </ToolActivityDisclosure>
            );
          }
          if (block.kind === "subagent") {
            return (
              <SubagentCard
                key={`${message.id}-subagent-${block.agentId}`}
                block={block}
                onStop={block.status === "running" ? () => onStopHelper(message.id) : undefined}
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
          return null;
        })}
      </div>
    </div>
  );
}
