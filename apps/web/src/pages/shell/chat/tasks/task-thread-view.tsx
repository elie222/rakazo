import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import type { TaskOutput, TaskThread } from "@rakazo/core";
import {
  formatTimeSeparator,
  helperCardState,
  isQuestionAskBlock,
  isTaskOutput,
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
  toast,
} from "@rakazo/ui-web";
import { cn } from "@rakazo/ui-web/lib/utils";
import { ChevronLeft, Ellipsis, FileText, ImageIcon, NotebookText, X } from "lucide-react";
import { useEffect, useRef } from "react";
import type { ArtifactTarget } from "../../../../lib/pages/artifact-open";
import { downloadArtifact } from "../../../../lib/pages/artifact-open";
import { useOpenPage } from "../../../../lib/pages/pages";
import { useArtifactImage } from "../../../../lib/pages/use-artifact-image";
import { useSave } from "../../../../lib/query/query";
import { errorText } from "../../../../lib/query/user-error";
import { useNearViewport } from "../../../../lib/use-near-viewport";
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

/** A picture's own thumbnail, loaded once it scrolls near. */
function ImageThumb({
  target,
  output,
}: {
  target: ArtifactTarget;
  output: Extract<TaskOutput, { kind: "image" }>;
}) {
  const box = useRef<HTMLSpanElement>(null);
  const visible = useNearViewport(box);
  const src = useArtifactImage(target, output.artifactId, visible);
  return (
    <span ref={box} className="flex size-full items-center justify-center">
      {src ? (
        <img src={src} alt="" className="size-full object-cover" />
      ) : (
        <ImageIcon aria-hidden size={16} strokeWidth={1.6} />
      )}
    </span>
  );
}

/** What a task made, one quiet row each: a picture's own thumbnail, or the kind of file or page. */
function OutputTiles({
  outputs,
  target,
  className,
}: {
  outputs: readonly TaskOutput[];
  target?: ArtifactTarget;
  className?: string;
}) {
  const openPage = useOpenPage();
  const { t } = useLingui();
  const open = (output: TaskOutput) => {
    if (output.kind === "page") return openPage(output.pageId);
    if (!target) return;
    downloadArtifact(target, output.artifactId, output.name).catch((error: unknown) =>
      toast.error(errorText(error, t`Couldn't open the file`)),
    );
  };
  return (
    <ul data-testid="task-thread-outputs" className={cn("flex flex-col gap-1", className)}>
      {outputs.map((output, index) => {
        const label = output.kind === "page" ? output.title : output.name;
        return (
          <li key={`${index}:${label}`} className="flex">
            <button
              type="button"
              onClick={() => open(output)}
              className="flex w-fit max-w-full cursor-pointer items-center gap-2.5 rounded-xl bg-muted/50 py-2 ps-2.5 pe-3.5 text-start outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            >
              <span className="flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-sm text-muted-foreground">
                {output.kind === "image" && target ? (
                  <ImageThumb target={target} output={output} />
                ) : output.kind === "image" ? (
                  <ImageIcon aria-hidden size={16} strokeWidth={1.6} />
                ) : output.kind === "page" ? (
                  <NotebookText aria-hidden size={16} strokeWidth={1.6} />
                ) : (
                  <FileText aria-hidden size={16} strokeWidth={1.6} />
                )}
              </span>
              <span className="min-w-0 truncate text-body text-foreground" dir="auto">
                {label}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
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
  }, [replyCount]);
  const time = (at: string) =>
    new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(new Date(at));
  const checklist = steps.length ? <Checklist steps={steps} defaultOpen={working} /> : null;
  const askBlock = task.ask?.blocks.find((block) => block.kind === "ask");
  const question = askBlock?.text;
  // A question takes its answer in the reply box, which resumes the helper; a request for approval
  // or for protected input is answered only on its own card in the chat.
  const answersHere = Boolean(askBlock && isQuestionAskBlock(askBlock));
  const ask =
    state === "input" && task.ask ? (
      <div data-testid="task-thread-ask" className="flex flex-col items-start gap-2">
        {question ? (
          <BotBubble>
            <ChatMarkdown onOpenPage={openPage}>{question}</ChatMarkdown>
          </BotBubble>
        ) : null}
        {onShowInChat ? (
          <Button
            variant="secondary"
            size="sm"
            className="shrink-0"
            onClick={() => task.ask && onShowInChat(task.ask.id)}
          >
            <Trans>Answer</Trans>
          </Button>
        ) : null}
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
  const canReply = Boolean(meId && onReply && task.messageId && !owner?.removed);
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
            {result}
            {replies}
          </>
        )}
        <div ref={endRef} />
      </div>
      {ask && !answersHere ? null : (
        <div className="sticky bottom-0 -mx-5 bg-background px-4 pt-2 pb-4">
          <ReplyBox
            draftKey={draftKey}
            testId="task-thread-reply"
            placeholder={owner?.removed ? t`This bot isn't in this chat anymore` : t`Add a reply`}
            voice={voice}
            attachFiles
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
