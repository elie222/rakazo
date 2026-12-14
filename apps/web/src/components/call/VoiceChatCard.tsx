import type { VoiceChatGroup } from "@autobots/core";
import { speechFromBlocks, voiceChatDuration, voiceChatSummary } from "@autobots/core";
import { buttonVariants, Collapsible, CollapsibleContent, cn } from "@autobots/ui-web";
import { useLingui } from "@lingui/react/macro";
import { ChevronDown, Phone } from "lucide-react";
import { useState } from "react";
import { BuiCard } from "../ai/primitives";

export function VoiceChatCard({
  group,
  revealMessageId,
}: {
  group: VoiceChatGroup;
  revealMessageId?: string;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const revealed =
    revealMessageId != null && group.messages.some((message) => message.id === revealMessageId);
  // A jump looks the row up in the same commit. Expand during render so the row exists,
  // and leave the card open after the request clears.
  if (revealed && !open) setOpen(true);
  const seconds = voiceChatDuration(group);
  const duration = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  const summary = voiceChatSummary(group);
  const transcript = group.messages.map((message) => ({
    id: message.id,
    role: message.role,
    // The marker is the card's own line, never a transcript turn.
    text: message === group.marker ? "" : speechFromBlocks(message.blocks).trim(),
  }));
  const expandable = transcript.some((line) => line.text);
  return (
    <BuiCard
      data-testid="voice-chat-card"
      // The user's own call sits on their side.
      className="ms-auto w-full max-w-[min(74%,calc(100%_-_6rem))]"
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          aria-expanded={expandable ? open : undefined}
          disabled={!expandable}
          onClick={() => setOpen((wasOpen) => !wasOpen)}
          className="flex min-w-0 flex-1 items-center gap-2 text-start disabled:cursor-default"
        >
          <Phone className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="text-body font-medium text-foreground">{t`Phone call`}</span>
          <span className="truncate text-label tabular-nums text-muted-foreground">{duration}</span>
          {expandable ? (
            <span
              className={cn(
                buttonVariants({ variant: "ghost", size: "icon-sm" }),
                "ms-auto pointer-events-none text-muted-foreground",
              )}
            >
              <span className="sr-only">{open ? t`Hide transcript` : t`Show transcript`}</span>
              <ChevronDown
                className={cn(
                  "size-4 transition-transform duration-150 ease-out motion-reduce:transition-none",
                  open && "rotate-180",
                )}
              />
            </span>
          ) : null}
        </button>
      </div>
      {!open && summary ? (
        <p className="truncate px-3 pb-2 text-body text-muted-foreground" dir="auto">
          {summary}
        </p>
      ) : null}
      <Collapsible open={open} className="contents">
        <CollapsibleContent className="flex flex-col">
          <div className="space-y-1.5 px-3 pb-3 text-body">
            {transcript.map((line) => {
              if (!line.text) {
                return <span key={line.id} data-message-id={line.id} className="sr-only" />;
              }
              return (
                <p
                  key={line.id}
                  data-message-id={line.id}
                  dir="auto"
                  className={cn(
                    line.role === "user"
                      ? "text-end text-muted-foreground"
                      : "rounded-md bg-muted/60 px-3 py-2 text-foreground",
                  )}
                >
                  {line.text}
                </p>
              );
            })}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </BuiCard>
  );
}
