import { useLingui } from "@lingui/react/macro";
import { useTimeout, useVoiceChatDuration } from "@rakazo/chat-ui/hooks";
import type { VoiceChatGroup } from "@rakazo/core";
import { callRequestBlock, speechFromBlocks, voiceChatSummary } from "@rakazo/core";
import { Button, buttonVariants, Collapsible, CollapsibleContent, cn } from "@rakazo/ui-web";
import { ChevronDown, Phone, PhoneIncoming, PhoneMissed } from "lucide-react";
import { Suspense, useLayoutEffect, useMemo, useState } from "react";
import { callClock } from "../../lib/calls/call-session";
import { MoneyCard } from "../../pages/shell/chat/money/lazy-money-card";
import { BuiCard } from "../ai/primitives";

export function VoiceChatCard({
  group,
  revealMessageId,
  onReveal,
  onCallBack,
}: {
  group: VoiceChatGroup;
  revealMessageId?: string;
  onReveal?: () => void;
  onCallBack?: () => void;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const revealed =
    revealMessageId != null && group.messages.some((message) => message.id === revealMessageId);
  // A jump looks the row up in the same commit. Expand during render so the row exists,
  // and leave the card open after the request clears.
  if (revealed && !open) setOpen(true);
  // On a cold load the parent already tried to scroll while this card was suspended.
  useLayoutEffect(() => {
    if (revealed && open) onReveal?.();
  }, [revealed, open, onReveal]);
  /** Present when the bot placed this call; the card then follows the call's outcome. */
  const request = callRequestBlock(group.messages[0]?.blocks);
  const seconds = useVoiceChatDuration(group, callClock);
  const duration = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  // Re-render at the ring's end so the card turns missed without waiting for the server.
  const [now, setNow] = useState(() => Date.now());
  const ringEnd = request?.status === "ringing" ? request.expiresAt : undefined;
  const untilRingEnd = useMemo(
    () => (ringEnd ? Math.max(0, Date.parse(ringEnd) - Date.now()) : null),
    [ringEnd],
  );
  useTimeout(() => setNow(Date.now()), untilRingEnd, ringEnd);
  const ringing =
    request?.status === "ringing" && Date.parse(request.expiresAt) > Math.max(now, Date.now());
  // A call that rang out reads as missed even before the server's ring-out lands.
  const missed =
    request?.status === "declined" ||
    request?.status === "missed" ||
    (request?.status === "ringing" && !ringing);
  const title = !request
    ? t`Phone call`
    : ringing
      ? t`Calling you…`
      : missed
        ? t`Missed call`
        : t`Incoming call`;
  const detail = !request
    ? duration
    : ringing
      ? ""
      : request.status === "declined"
        ? t`You declined`
        : missed
          ? ""
          : duration;
  const summary = missed || ringing ? (request?.reason ?? "") : voiceChatSummary(group);
  // The opening was spoken, not posted: show it as the call's first bot turn.
  const transcript = [
    ...(request && !missed && !ringing && request.opening
      ? [{ id: `${group.key}:opening`, role: "bot", text: request.opening, money: undefined }]
      : []),
    ...group.messages.map((message) => ({
      id: message.id,
      role: message.role,
      // The request and the marker are the card's own lines, never transcript turns.
      text:
        message === group.marker || callRequestBlock(message.blocks)
          ? ""
          : speechFromBlocks(message.blocks).trim(),
      money: message.blocks.find((block) => block.kind === "money"),
    })),
  ];
  const expandable = transcript.some((line) => line.text || line.money);
  const Icon = !request ? Phone : missed ? PhoneMissed : PhoneIncoming;
  return (
    <BuiCard
      data-testid="voice-chat-card"
      data-call-status={request?.status}
      className={cn(
        "w-full max-w-[min(74%,calc(100%_-_6rem))]",
        // The user's own call sits on their side; the bot's call on the bot's.
        request ? "me-auto" : "ms-auto",
      )}
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          aria-expanded={expandable ? open : undefined}
          disabled={!expandable}
          onClick={() => setOpen((wasOpen) => !wasOpen)}
          className="flex min-w-0 flex-1 items-center gap-2 text-start disabled:cursor-default"
        >
          <Icon
            className={cn(
              "size-4 shrink-0",
              missed ? "text-destructive" : ringing ? "text-success" : "text-muted-foreground",
            )}
            aria-hidden="true"
          />
          <span className="text-body font-medium text-foreground">{title}</span>
          {detail ? (
            <span className="truncate text-label tabular-nums text-muted-foreground">{detail}</span>
          ) : null}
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
        {missed && onCallBack ? (
          <Button size="sm" className="shrink-0" onClick={onCallBack}>
            {t`Call back`}
          </Button>
        ) : null}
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
              if (line.money) {
                return (
                  <div key={line.id} data-message-id={line.id}>
                    <Suspense fallback={null}>
                      <MoneyCard block={line.money} />
                    </Suspense>
                  </div>
                );
              }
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
