import { cn } from "@rakazo/ui-web";
import type { ReactNode } from "react";

export function ChatBubble({
  speaker,
  children,
  className,
  quoteMessageId,
  otherAuthor,
}: {
  speaker: "user" | "bot";
  children: ReactNode;
  className?: string;
  quoteMessageId?: string;
  otherAuthor?: boolean;
}) {
  return (
    <div
      data-testid={speaker === "user" ? "message-user-bubble" : "message-bot-bubble"}
      data-quote-message-id={quoteMessageId}
      dir="auto"
      className={cn(
        "max-w-full rounded-2xl px-4 py-2.5 text-body-lg",
        speaker === "user" && "whitespace-pre-wrap wrap-anywhere",
        speaker === "bot"
          ? "bg-muted text-foreground"
          : otherAuthor
            ? "bg-muted text-foreground/90"
            : "bg-chat-user text-chat-user-foreground",
        className,
      )}
    >
      {children}
    </div>
  );
}
