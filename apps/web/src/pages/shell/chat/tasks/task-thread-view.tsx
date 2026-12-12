import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { TaskOutput, TaskThread } from "@rakazo/core";
import {
  formatTimeSeparator,
  helperCardState,
  isQuestionAskBlock,
  isTaskOutput,
  newClientId,
  otherAuthor,
  taskDisplayState,
  taskMessageText,
  taskSteps,
} from "@rakazo/core";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  SectionHeading,
} from "@rakazo/ui-web";
import { cn } from "@rakazo/ui-web/lib/utils";
import { ChevronLeft, Ellipsis, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { ArtifactFileCard } from "../../../../components/messages/ArtifactFileCard";
import { AskCard } from "../../../../components/messages/AskCard";
import { McpAppCard } from "../../../../components/messages/McpAppCard";
import { PageBlockCard } from "../../../../components/pages/PageBlockCard";
import type { ArtifactTarget } from "../../../../lib/pages/artifact-open";
import { useOpenPage } from "../../../../lib/pages/pages";
import { useSave } from "../../../../lib/query/query";
import { ArtifactImage, ChartBlockView } from "../message-cards";
import { ProductsBlockView } from "../products-block";
import { Checklist, TypingDots } from "./task-checklist";
import { useTaskThreads } from "./task-model";
import {
  BotBubble,
  BotMark,
  iconButton,
  StateLabel,
  stateTone,
  taskBot,
  UserBubble,
} from "./task-parts";
import type { TaskVoice } from "./task-reply-box";
import { ReplyBox } from "./task-reply-box";
import type { PanelProps } from "./task-threads-panel";

function OutputTiles({
  outputs,
  target,
  className,
}: {
  outputs: readonly TaskOutput[];
  target?: ArtifactTarget;
  className?: string;
}) {
  return (
    <div data-testid="task-thread-outputs" className={cn("flex min-w-0 flex-col gap-2", className)}>
      {outputs.map((block, index) => {
        switch (block.kind) {
          case "chart":
            return <ChartBlockView key={index} {...block} />;
          case "products":
            return <ProductsBlockView key={index} items={block.items} />;
          case "app":
            return target && <McpAppCard key={index} block={block} target={target} />;
          case "page":
            return <PageBlockCard key={index} block={block} updated={false} />;
          case "image":
            return target && <ArtifactImage key={index} target={target} {...block} />;
          case "file":
            return target && <ArtifactFileCard key={index} target={target} {...block} />;
          default:
            return null;
        }
      })}
    </div>
  );
}

export function TaskThreadView({
  task,
  onSelect,
  onClose,
  resolved,
  onToggleResolved,
  onStop,
  onReply,
  onShowInChat,
  voice,
  artifactTarget,
  members,
  meId,
}: PanelProps & { task: TaskThread; voice?: TaskVoice | null }) {
  const { t, i18n } = useLingui();
  const openPage = useOpenPage();
  const stop = useSave({
    save: async () => onStop?.(task),
    failed: t`Couldn't stop the task`,
  });
  const state = taskDisplayState(task, resolved);
  const working = task.run === "working";
  const steps = taskSteps(task.block);
  const { body } = helperCardState(task.block);
  const locale = i18n.locale || "en";
  const labels = { today: t`Today`, yesterday: t`Yesterday` };
  const endRef = useRef<HTMLDivElement>(null);
  const replyCount = task.replies.length;
  const owner = taskBot(task, members);
  // Keep unsent drafts with the account, chat, and task where they were composed.
  const draftKey = `${meId ?? ""}\n${task.threadId}\n${task.id}`;
  // "Show in chat" goes to a row the chat draws: the request, or the card when the chat shows it.
  const hidden = useTaskThreads()?.layout.hidden;
  const inChat =
    task.root?.id ?? (task.messageId && !hidden?.has(task.messageId) ? task.messageId : undefined);
  useEffect(() => {
    let scroller = endRef.current?.parentElement ?? null;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement;
    }
    const frame = requestAnimationFrame(() => {
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    });
    return () => cancelAnimationFrame(frame);
  }, [replyCount, task.settledAt, task.ask?.id]);
  const time = (at: string) =>
    new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(new Date(at));
  const checklist = steps.length ? <Checklist steps={steps} defaultOpen={working} /> : null;
  const askBlock = task.ask?.blocks.find((block) => block.kind === "ask");
  const canReply = Boolean(onReply && task.messageId && !owner?.removed);
  const answersHere = askBlock && isQuestionAskBlock(askBlock);
  const ask =
    state === "input" && task.ask && askBlock ? (
      <div data-testid="task-thread-ask" className="flex flex-col items-start gap-2">
        {answersHere && canReply && onReply ? (
          <AskCard
            key={task.ask.id}
            block={askBlock}
            canAnswer
            canDismiss={false}
            onDismiss={async () => {}}
            onAnswer={async (answer) => {
              await onReply(task, answer, [], newClientId());
            }}
          />
        ) : (
          <>
            <BotBubble>
              <ChatMarkdown onOpenPage={openPage}>{askBlock.text}</ChatMarkdown>
            </BotBubble>
            {onShowInChat ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => task.ask && onShowInChat(task.ask.id)}
              >
                <Trans>Answer</Trans>
              </Button>
            ) : null}
          </>
        )}
      </div>
    ) : null;
  const result =
    (task.run === "done" || task.run === "failed") && (body || task.outputs.length) ? (
      <div className="flex flex-col gap-1.5">
        {task.settledAt ? (
          <p className="ps-1 text-body-sm text-faint-foreground">{time(task.settledAt)}</p>
        ) : null}
        {body ? (
          <BotBubble>
            <div data-testid="task-thread-body">
              <ChatMarkdown onOpenPage={openPage}>{body}</ChatMarkdown>
            </div>
          </BotBubble>
        ) : null}
        {task.outputs.length ? (
          <OutputTiles outputs={task.outputs} target={artifactTarget} className="items-start" />
        ) : null}
      </div>
    ) : null;
  const settledAt = task.settledAt ? Date.parse(task.settledAt) : null;
  const firstFollowUp =
    settledAt === null
      ? 0
      : task.replies.findIndex((reply) => Date.parse(reply.createdAt) >= settledAt);
  const split = firstFollowUp < 0 ? replyCount : firstFollowUp;
  const replies = task.replies.map((reply, i) => {
    const previous = task.replies[i - 1];
    const gap =
      new Date(reply.createdAt).getTime() - new Date(previous?.createdAt ?? task.cardAt).getTime();
    const text = taskMessageText(reply);
    const made = reply.blocks.filter(isTaskOutput);
    const botReply = reply.role === "bot";
    const author = !botReply && otherAuthor(reply.author, meId);
    return (
      <div key={reply.id} className="flex flex-col gap-2">
        {!previous || gap > 5 * 60_000 ? (
          <p className="pt-2 text-center text-label text-faint-foreground">
            {formatTimeSeparator(reply.createdAt, locale, labels)}
          </p>
        ) : null}
        {author ? (
          <p className="text-end text-body-sm text-faint-foreground" dir="auto">
            {author.name}
          </p>
        ) : null}
        {text &&
          (botReply ? (
            <BotBubble>
              <ChatMarkdown onOpenPage={openPage}>{text}</ChatMarkdown>
            </BotBubble>
          ) : (
            <UserBubble>{text}</UserBubble>
          ))}
        {made.length ? (
          <OutputTiles
            outputs={made}
            target={artifactTarget}
            className={botReply ? "items-start" : "items-end"}
          />
        ) : null}
      </div>
    );
  });
  return (
    <section
      data-testid="task-thread-detail"
      aria-label={task.block.name}
      className="-mb-[17px] flex min-h-full flex-col"
    >
      <header className="sticky top-0 z-10 -mx-5 flex items-center gap-1 bg-background px-3 pt-3 pb-3 md:pt-2 md:pb-4">
        <button
          type="button"
          aria-label={t`All tasks`}
          onClick={() => onSelect(null)}
          className={iconButton}
        >
          <ChevronLeft aria-hidden size={20} strokeWidth={1.75} />
        </button>
        <div className="min-w-0 flex-1 ps-0.5">
          <SectionHeading as="h2" className="truncate" dir="auto">
            {task.block.name}
          </SectionHeading>
          <p
            data-testid="task-thread-status"
            className="flex min-w-0 items-center gap-2 text-body-sm text-muted-foreground"
          >
            {owner ? <BotMark bot={owner} small /> : null}
            <span
              data-testid="task-thread-state"
              data-state={state}
              className={cn("shrink-0", stateTone(state))}
            >
              <StateLabel state={state} />
            </span>
          </p>
        </div>
        {state === "review" || state === "failed" || state === "done" ? (
          <Button
            size="sm"
            variant={state === "done" ? "secondary" : "default"}
            data-testid="task-thread-resolve"
            aria-pressed={state === "done"}
            className="me-1 shrink-0"
            onClick={() => onToggleResolved(task.id)}
          >
            {state === "done" ? <Trans>Reopen</Trans> : <Trans>Mark done</Trans>}
          </Button>
        ) : null}
        {(onShowInChat && inChat) || (working && onStop && task.messageId) ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={t`More`}
              render={<button type="button" className={iconButton} />}
            >
              <Ellipsis aria-hidden size={18} strokeWidth={1.75} />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto min-w-44">
              {onShowInChat && inChat ? (
                <DropdownMenuItem
                  data-testid="task-thread-show-in-chat"
                  onClick={() => onShowInChat(inChat)}
                >
                  <Trans>Show in chat</Trans>
                </DropdownMenuItem>
              ) : null}
              {working && onStop && task.messageId ? (
                <DropdownMenuItem
                  data-testid="task-thread-stop"
                  disabled={stop.pending}
                  onClick={() => stop.run()}
                >
                  <Trans>Stop task</Trans>
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
        <button type="button" aria-label={t`Close panel`} onClick={onClose} className={iconButton}>
          <X aria-hidden size={19} strokeWidth={1.75} />
        </button>
      </header>
      <div className="flex flex-1 flex-col gap-4 px-1 pt-2 pb-6">
        <div data-testid="task-thread-brief" className="flex flex-col gap-1">
          <p className="text-body-sm text-faint-foreground">
            <Trans>Brief</Trans>
          </p>
          <p className="text-body text-muted-foreground wrap-anywhere" dir="auto">
            {task.block.task}
          </p>
        </div>
        {working && replyCount ? null : (
          <p className="pt-2 text-center text-label text-faint-foreground">
            {formatTimeSeparator(task.createdAt, locale, labels)}
          </p>
        )}
        {working ? (
          <>
            {replies}
            {checklist}
            {ask ?? (checklist ? null : <TypingDots />)}
          </>
        ) : (
          <>
            {checklist}
            {replies.slice(0, split)}
            {result}
            {replies.slice(split)}
          </>
        )}
        <div ref={endRef} />
      </div>
      {ask && (!answersHere || askBlock?.actions?.length) ? null : (
        <div className="sticky bottom-0 -mx-5 bg-background px-4 pt-2 pb-4">
          <ReplyBox
            draftKey={draftKey}
            placeholder={owner?.removed ? t`This bot isn't in this chat anymore` : t`Add a reply`}
            voice={voice}
            onSend={
              canReply && onReply
                ? (text, files, clientNonce, imageHandling) =>
                    onReply(task, text, files, clientNonce, imageHandling)
                : undefined
            }
          />
        </div>
      )}
    </section>
  );
}
