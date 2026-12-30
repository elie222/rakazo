import { cn } from "@rakazo/ui-web";
import type { ReactNode } from "react";

export function ChatBubble({
  speaker,
  dir = "auto",
  children,
  className,
  quoteMessageId,
  tint,
}: {
  speaker: "user" | "bot";
  dir?: "rtl" | "auto";
  children: ReactNode;
  className?: string;
  quoteMessageId?: string;
  /** The bubble color of someone else in a shared chat. */
  tint?: string;
}) {
  return (
    <div
      data-testid={speaker === "user" ? "message-user-bubble" : "message-bot-bubble"}
      data-quote-message-id={quoteMessageId}
      dir={dir}
      className={cn(
        "max-w-full rounded-2xl px-4 py-2.5 text-body-lg",
        speaker === "user" && "whitespace-pre-wrap wrap-anywhere",
        speaker === "bot" || tint
          ? "bg-muted text-foreground"
          : "bg-chat-user text-chat-user-foreground",
        className,
      )}
      style={tint ? { backgroundColor: tint } : undefined}
    >
      {children}
    </div>
  );
}
