import { Trans, useLingui } from "@lingui/react/macro";
import type { TaskThread, TaskThreadState } from "@rakazo/core";
import { BotAvatar } from "@rakazo/ui-web";
import { cn } from "@rakazo/ui-web/lib/utils";
import type { ReactNode } from "react";
import type { TaskBot } from "./task-model";

/** Only a question waiting on the reader and a failure take a colour. */
export function stateTone(state: TaskThreadState) {
  return state === "input" ? "text-warning" : state === "failed" ? "text-destructive" : undefined;
}

export function StateLabel({ state }: { state: TaskThreadState }) {
  switch (state) {
    case "working":
      return <Trans>Working</Trans>;
    case "input":
      return <Trans>Needs input</Trans>;
    case "review":
      return <Trans>Ready for review</Trans>;
    case "stopped":
      return <Trans>Stopped</Trans>;
    case "failed":
      return <Trans>Failed</Trans>;
    default:
      return <Trans>Done</Trans>;
  }
}

/** Whose task it is, in a chat with several bots: the bot's face and name, quietly. */
export function BotMark({
  bot,
  small,
  showName = true,
  className,
}: {
  bot: TaskBot;
  small?: boolean;
  showName?: boolean;
  className?: string;
}) {
  const { t } = useLingui();
  const label = bot.name || t`Removed bot`;
  return (
    <span
      data-testid="task-thread-bot"
      title={showName ? undefined : label}
      className={cn("inline-flex min-w-0 items-center gap-1.5 align-top", className)}
    >
      <BotAvatar
        color={bot.color}
        avatarSet={bot.avatarSet}
        identity={bot.id}
        size={small ? 14 : 16}
        className={bot.removed ? "opacity-50 grayscale" : undefined}
      />
      {showName ? (
        <span className="truncate" dir="auto">
          {label}
        </span>
      ) : null}
    </span>
  );
}

export function BotBubble({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "w-fit max-w-[88%] rounded-2xl bg-muted px-4 py-2.5 text-body-lg text-foreground wrap-anywhere",
        className,
      )}
      dir="auto"
    >
      {children}
    </div>
  );
}

export function UserBubble({ children }: { children: ReactNode }) {
  return (
    <div
      className="ms-auto w-fit max-w-[85%] whitespace-pre-wrap rounded-2xl bg-chat-user px-4 py-2.5 text-body-lg text-chat-user-foreground wrap-anywhere"
      dir="auto"
    >
      {children}
    </div>
  );
}

export const iconButton =
  "flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-foreground/80 outline-none transition-colors duration-150 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent motion-reduce:transition-none";

/** The bot a task belongs to, where the chat has several. */
export function taskBot(task: TaskThread, members: readonly TaskBot[] | undefined) {
  return members && members.length > 1
    ? members.find((member) => member.id === task.botId)
    : undefined;
}
