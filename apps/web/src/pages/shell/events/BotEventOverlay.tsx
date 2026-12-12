import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { BotAvatarSet, SpaceEventDetail, SpaceEventReceiver } from "@rakazo/contracts";
import {
  BotAvatar,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  SectionHeading,
  Spinner,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeftIcon,
  ChevronRightIcon,
  MessagesSquareIcon,
  RotateCcwIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import type { CSSProperties } from "react";
import { useLayoutEffect, useRef, useState } from "react";
import { Notice } from "../../../components/Notice";
import { WindowChrome } from "../../../components/WindowChrome";
import { desktopBridge, windowChromeKind } from "../../../lib/platform/desktop";
import { useSpaceQueries } from "../../../lib/query/query";
import { errorCode } from "../../../lib/query/user-error";
import { FALLBACK_BOT_COLOR } from "../chat/chat-shared";
import type { EventMatch } from "./bot-event-match";
import { eventMatches } from "./bot-event-match";

type PeerBot = (botId: string) => { color: string; avatarSet?: BotAvatarSet } | undefined;
type Peer = { peerBotId: string; peerBotName: string };

const ROW_HEIGHT = 92;
const TRUNK_SHARE = 0.45;

/** Full-screen view-only picture of one bot event: who sent it, who it woke and why. */
export function BotEventOverlay({
  botId,
  botName,
  eventId,
  from,
  peerBot,
  onOpenPeer,
  onBack,
  onClose,
}: {
  botId: string;
  botName: string;
  eventId: string;
  /** The bot-to-bot conversation it was opened from, which Back returns to. */
  from: Peer | null;
  peerBot: PeerBot;
  onOpenPeer: (peer: Peer) => void;
  onBack: () => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const chromeKind = windowChromeKind(desktopBridge());
  const hasWindowChrome = chromeKind !== "none";
  const queries = useSpaceQueries();
  const detail = useQuery({
    ...queries.routines.spaceEvent.queryOptions({ input: { botId, eventId } }),
    // Only its owner can open an event, and a pruned one is gone for good.
    retry: (count, error) => errorCode(error) !== "NOT_FOUND" && count < 2,
  });
  const event = detail.data;
  const pair = from ?? (event ? eventPair(event, botId) : null);
  const openPair = (peer: Peer) =>
    from && peer.peerBotId === from.peerBotId ? onBack() : onOpenPeer(peer);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        // Escape steps back up to the conversation it came from; the X closes both.
        if (!open) (from ? onBack : onClose)();
      }}
    >
      <DialogContent
        data-testid="bot-event-view"
        showCloseButton={false}
        className="inset-0 top-0 left-0 flex h-full w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none bg-background p-0 text-foreground ring-0 sm:max-w-none"
      >
        <div
          dir={chromeKind === "darwin" ? "ltr" : undefined}
          className={`app-drag grid items-center gap-4 border-b border-sidebar-border px-[18px] py-3.5 ${
            hasWindowChrome
              ? "grid-cols-[72px_minmax(0,1fr)_72px]"
              : "grid-cols-[1.75rem_minmax(0,1fr)_1.75rem]"
          }`}
        >
          <div>{hasWindowChrome ? <WindowChrome /> : null}</div>
          <nav
            aria-label={t`Breadcrumb`}
            data-testid="bot-event-breadcrumb"
            className="app-no-drag flex min-w-0 max-w-full items-center justify-self-center gap-1.5 text-body-sm"
          >
            {from ? (
              <Button variant="ghost" size="icon-sm" aria-label={t`Back`} onClick={onBack}>
                <ArrowLeftIcon className="rtl:rotate-180" />
              </Button>
            ) : null}
            <button
              type="button"
              data-testid="bot-event-crumb-chat"
              onClick={pair ? () => openPair(pair) : onClose}
              className="flex min-w-0 max-w-[55%] shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
            >
              <BotAvatar
                avatarSet={peerBot(botId)?.avatarSet}
                color={peerBot(botId)?.color ?? FALLBACK_BOT_COLOR}
                identity={botId}
                size={18}
              />
              <span className="truncate" dir="auto">
                {botName}
              </span>
              {pair ? (
                <>
                  <span aria-hidden="true">⇄</span>
                  <BotAvatar
                    avatarSet={peerBot(pair.peerBotId)?.avatarSet}
                    color={peerBot(pair.peerBotId)?.color ?? FALLBACK_BOT_COLOR}
                    identity={pair.peerBotId}
                    size={18}
                  />
                  <span className="truncate" dir="auto">
                    {pair.peerBotName}
                  </span>
                </>
              ) : null}
            </button>
            <ChevronRightIcon
              aria-hidden="true"
              className="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
            />
            <DialogTitle
              className="flex min-w-0 items-center gap-2 rounded-full bg-muted px-3.5 py-1.5 font-medium"
              dir="auto"
            >
              <ZapIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate font-mono">{event?.topic ?? t`Event`}</span>
            </DialogTitle>
          </nav>
          <DialogClose
            aria-label={t`Close`}
            render={
              <Button variant="ghost" size="icon-sm" className="app-no-drag justify-self-end" />
            }
          >
            <XIcon />
          </DialogClose>
        </div>
        {detail.isPending ? (
          <div className="grid flex-1 place-items-center">
            <Spinner aria-label={t`Loading…`} />
          </div>
        ) : !event ? (
          <div className="grid flex-1 place-items-center px-8 text-center text-body text-muted-foreground/80">
            <div className="flex flex-col items-center gap-3">
              {errorCode(detail.error) === "NOT_FOUND" ? (
                <Trans>This event isn't available to you.</Trans>
              ) : (
                <>
                  <Trans>Could not load this event.</Trans>
                  <Button variant="secondary" size="sm" onClick={() => void detail.refetch()}>
                    <Trans>Retry now</Trans>
                  </Button>
                </>
              )}
            </div>
          </div>
        ) : (
          <div className="rk-scroll min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto flex w-full max-w-4xl flex-col gap-8 px-5 py-8 md:py-10">
              <EventFlow event={event} botId={botId} peerBot={peerBot} onOpenPeer={onOpenPeer} />
              <EventData event={event} />
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The one other bot this event passed between and the open chat's bot, if there is just one. */
function eventPair(event: SpaceEventDetail, botId: string): Peer | null {
  if (event.sender.botId !== botId) {
    return { peerBotId: event.sender.botId, peerBotName: event.sender.name };
  }
  const others = event.receivers.filter((receiver) => receiver.fired && receiver.botId !== botId);
  const [only] = others;
  return others.length === 1 && only ? { peerBotId: only.botId, peerBotName: only.name } : null;
}

function eventTime(iso: string, locale: string) {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: new Date(iso).toDateString() === new Date().toDateString() ? undefined : "medium",
    timeStyle: "medium",
  }).format(new Date(iso));
}

/** Read when the view opens; the view is short-lived, so a change mid-view waits for the next. */
function useReducedMotion() {
  const [reduced] = useState(
    () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
  );
  return reduced;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    setWidth(element.clientWidth);
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

function EventFlow({
  event,
  botId,
  peerBot,
  onOpenPeer,
}: {
  event: SpaceEventDetail;
  botId: string;
  peerBot: PeerBot;
  onOpenPeer: (peer: Peer) => void;
}) {
  const { t, i18n } = useLingui();
  const reducedMotion = useReducedMotion();
  const [play, setPlay] = useState(0);
  const [wireRef, wireWidth] = useWidth<HTMLDivElement>();
  const receivers = [...event.receivers].sort((a, b) => Number(b.fired) - Number(a.fired));
  const rows = Math.max(receivers.length, 1);
  const height = rows * ROW_HEIGHT;
  const centerY = height / 2;
  const chipX = wireWidth * TRUNK_SHARE;
  const sender = peerBot(event.sender.botId);
  const senderColor = sender?.color ?? FALLBACK_BOT_COLOR;
  const historyWith = (bot: { botId: string; name: string }) =>
    // The bot-to-bot history is told from the open chat's side, so it pairs only with that bot.
    bot.botId !== botId && (event.sender.botId === botId || bot.botId === event.sender.botId)
      ? () => onOpenPeer({ peerBotId: bot.botId, peerBotName: bot.name })
      : undefined;
  const fired = receivers.filter((receiver) => receiver.fired).length;

  return (
    <section aria-label={t`Who this event reached`} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2 text-body-sm text-muted-foreground">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>{eventTime(event.createdAt, i18n.locale || "en")}</span>
          {event.hop > 1 ? <span>{t`Step ${event.hop}`}</span> : null}
          <span className="text-foreground/80">
            {event.deliveredAt
              ? t`${plural(fired, { one: "Woke # bot", other: "Woke # bots" })}`
              : t`Waiting to be delivered`}
          </span>
        </div>
        {reducedMotion ? null : (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t`Replay`}
            onClick={() => setPlay((count) => count + 1)}
          >
            <RotateCcwIcon />
          </Button>
        )}
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[13rem_minmax(12rem,1fr)_minmax(0,23rem)] sm:gap-0">
        <div className="flex items-center" style={wireWidth > 0 ? { height } : undefined}>
          <BotNode
            key={play}
            glow={arrival(senderColor, reducedMotion ? null : 0)}
            name={event.sender.name}
            botId={event.sender.botId}
            color={senderColor}
            avatarSet={sender?.avatarSet}
            caption={t`Sent`}
            onOpenHistory={historyWith(event.sender)}
          />
        </div>
        <div ref={wireRef} className="relative hidden sm:block" style={{ height }}>
          {wireWidth > 0 ? (
            <svg
              key={play}
              aria-hidden="true"
              width={wireWidth}
              height={height}
              className="absolute inset-0 overflow-visible"
            >
              <path
                d={`M 0 ${centerY} H ${chipX}`}
                className="stroke-foreground/25"
                strokeWidth={1.5}
                fill="none"
              />
              {receivers.map((receiver, index) => {
                const y = index * ROW_HEIGHT + ROW_HEIGHT / 2;
                const d = branchPath(chipX, centerY, wireWidth, y);
                return (
                  <g key={`${receiver.botId}-${receiver.fired}`}>
                    <path
                      d={d}
                      fill="none"
                      strokeWidth={1.5}
                      strokeDasharray={receiver.fired ? undefined : "3 4"}
                      className={receiver.fired ? "stroke-foreground/35" : "stroke-foreground/15"}
                    />
                    {receiver.fired && !reducedMotion ? (
                      <circle r={4} style={{ fill: botColor(peerBot, receiver) }} opacity={0}>
                        <animate
                          attributeName="opacity"
                          values="0;1;1;0"
                          keyTimes="0;0.1;0.85;1"
                          dur={`${BRANCH_SECONDS}s`}
                          begin={`${branchStart(index)}s`}
                          fill="freeze"
                        />
                        <animateMotion
                          path={d}
                          dur={`${BRANCH_SECONDS}s`}
                          begin={`${branchStart(index)}s`}
                          fill="freeze"
                          calcMode="spline"
                          keyTimes="0;1"
                          keySplines="0.3 0 0.2 1"
                        />
                      </circle>
                    ) : null}
                  </g>
                );
              })}
              {reducedMotion ? null : (
                <circle r={4} style={{ fill: senderColor }} opacity={0}>
                  <animate
                    attributeName="opacity"
                    values="0;1;1;0"
                    keyTimes="0;0.1;0.9;1"
                    dur={`${SEND_SECONDS}s`}
                    fill="freeze"
                  />
                  <animateMotion
                    path={`M 0 ${centerY} H ${chipX}`}
                    dur={`${SEND_SECONDS}s`}
                    fill="freeze"
                    calcMode="spline"
                    keyTimes="0;1"
                    keySplines="0.3 0 0.2 1"
                  />
                </circle>
              )}
            </svg>
          ) : null}
          <div
            className="absolute -translate-x-1/2 -translate-y-1/2"
            style={{ left: chipX, top: centerY }}
          >
            <EventChip key={play} topic={event.topic} reducedMotion={reducedMotion} />
          </div>
        </div>
        <div className="flex justify-center sm:hidden">
          <EventChip topic={event.topic} reducedMotion />
        </div>
        <ul className="flex flex-col">
          {receivers.length === 0 ? (
            <li
              className="flex items-center text-body text-muted-foreground"
              style={{ height: ROW_HEIGHT }}
            >
              {event.deliveredAt ? (
                <Trans>No bot listens for this yet.</Trans>
              ) : (
                <Trans>Delivering…</Trans>
              )}
            </li>
          ) : (
            receivers.map((receiver, index) => (
              <li
                key={`${receiver.botId}-${receiver.fired}`}
                className="flex items-center py-1.5"
                style={wireWidth > 0 ? { height: ROW_HEIGHT } : undefined}
              >
                <ReceiverNode
                  key={play}
                  glow={arrival(
                    botColor(peerBot, receiver),
                    receiver.fired && !reducedMotion ? branchStart(index) + BRANCH_SECONDS : null,
                  )}
                  receiver={receiver}
                  matches={eventMatches(receiver, event.data)}
                  color={botColor(peerBot, receiver)}
                  avatarSet={peerBot(receiver.botId)?.avatarSet}
                  onOpenHistory={historyWith(receiver)}
                />
              </li>
            ))
          )}
        </ul>
      </div>
    </section>
  );
}

const SEND_SECONDS = 0.55;
const BRANCH_SECONDS = 0.9;
const BRANCH_STAGGER = 0.12;

function branchStart(index: number) {
  return SEND_SECONDS + index * BRANCH_STAGGER;
}

/** Lights a bot up when the event reaches it; nothing under reduced motion. */
function arrival(color: string, delay: number | null): CSSProperties | undefined {
  return delay === null
    ? undefined
    : ({
        "--event-color": color,
        animation: `rk-event-arrive 0.7s ease-out ${delay}s both`,
      } as CSSProperties);
}

function botColor(peerBot: PeerBot, receiver: { botId: string }) {
  return peerBot(receiver.botId)?.color ?? FALLBACK_BOT_COLOR;
}

function branchPath(fromX: number, fromY: number, toX: number, toY: number) {
  const bend = (toX - fromX) / 2;
  return `M ${fromX} ${fromY} C ${fromX + bend} ${fromY}, ${toX - bend} ${toY}, ${toX} ${toY}`;
}

function EventChip({ topic, reducedMotion }: { topic: string; reducedMotion: boolean }) {
  return (
    <div
      data-testid="bot-event-chip"
      className={`flex max-w-[14rem] items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-body-sm shadow-sm ${
        reducedMotion ? "" : "animate-in fade-in-0 zoom-in-95 delay-500 duration-200 fill-mode-both"
      }`}
    >
      <ZapIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate font-mono">{topic}</span>
    </div>
  );
}

function BotNode({
  name,
  botId,
  color,
  avatarSet,
  caption,
  glow,
  onOpenHistory,
}: {
  glow?: CSSProperties;
  name: string;
  botId: string;
  color: string;
  avatarSet?: BotAvatarSet;
  caption: string;
  onOpenHistory?: () => void;
}) {
  return (
    <div
      style={glow}
      className="flex w-full min-w-0 items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2.5"
    >
      <BotAvatar avatarSet={avatarSet} color={color} identity={botId} size={32} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-body-lg font-medium" style={{ color }} dir="auto">
          {name}
        </div>
        <div className="text-label text-muted-foreground">{caption}</div>
      </div>
      {onOpenHistory ? <HistoryButton name={name} onClick={onOpenHistory} /> : null}
    </div>
  );
}

function HistoryButton({ name, onClick }: { name: string; onClick: () => void }) {
  const { t } = useLingui();
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={t`Conversation with ${name}`}
      title={t`Conversation with ${name}`}
      onClick={onClick}
      className="shrink-0"
    >
      <MessagesSquareIcon />
      <Trans>Chat</Trans>
    </Button>
  );
}

function ReceiverNode({
  glow,
  receiver,
  matches,
  color,
  avatarSet,
  onOpenHistory,
}: {
  glow?: CSSProperties;
  receiver: SpaceEventReceiver;
  matches: EventMatch[];
  color: string;
  avatarSet?: BotAvatarSet;
  onOpenHistory?: () => void;
}) {
  return (
    <div
      data-testid="bot-event-receiver"
      data-fired={receiver.fired}
      style={glow}
      className={`flex h-full w-full min-w-0 items-center gap-2.5 rounded-xl border px-3 py-2.5 ${
        receiver.fired ? "border-border bg-card" : "border-dashed border-border/70 opacity-70"
      }`}
    >
      <BotAvatar avatarSet={avatarSet} color={color} identity={receiver.botId} size={32} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span
            className="truncate text-body-lg font-medium"
            style={{ color: receiver.fired ? color : undefined }}
            dir="auto"
          >
            {receiver.name}
          </span>
          {receiver.fired ? null : (
            <span className="shrink-0 text-label text-muted-foreground">
              <Trans>Didn't match</Trans>
            </span>
          )}
        </div>
        <div className="truncate text-body-sm text-muted-foreground" dir="auto">
          {receiver.routines.map((routine) => routine.name).join(", ")}
        </div>
        {matches.length > 0 ? (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {matches.map((match) => (
              <MatchLozenge key={match.field} match={match} fired={receiver.fired} />
            ))}
          </div>
        ) : null}
      </div>
      {onOpenHistory ? <HistoryButton name={receiver.name} onClick={onOpenHistory} /> : null}
    </div>
  );
}

function MatchLozenge({ match, fired }: { match: EventMatch; fired: boolean }) {
  const { t } = useLingui();
  const wanted = match.wanted.join(" / ");
  return (
    <span
      data-testid="bot-event-match"
      className={`inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 font-mono text-label ${
        fired
          ? "bg-success/15 text-success"
          : "border border-dashed border-border text-muted-foreground"
      }`}
    >
      <span className="truncate">
        {fired ? `${match.field}: ${match.actual ?? wanted}` : t`wants ${match.field}: ${wanted}`}
      </span>
      {!fired && match.actual !== undefined ? (
        <span className="shrink-0 border-s border-border ps-1 text-faint-foreground">
          {t`was ${match.actual}`}
        </span>
      ) : null}
    </span>
  );
}

function EventData({ event }: { event: SpaceEventDetail }) {
  const { t } = useLingui();
  const matched = new Set(
    event.receivers
      .filter((receiver) => receiver.fired)
      .flatMap((receiver) => eventMatches(receiver, event.data).map((match) => match.key)),
  );
  const entries = Object.entries(event.data);
  return (
    <section aria-label={t`Event data`} className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <SectionHeading>
          <Trans>Data</Trans>
        </SectionHeading>
      </div>
      {entries.length === 0 ? (
        <Notice tone="warning">
          <Trans>This event carried no data.</Trans>
        </Notice>
      ) : (
        <pre
          data-testid="bot-event-json"
          className="rk-scroll overflow-x-auto rounded-xl border border-border bg-card px-4 py-3 font-mono text-body-sm leading-6"
        >
          <span className="text-muted-foreground">{"{"}</span>
          {entries.map(([key, value], index) => (
            <div
              key={key}
              data-matched={matched.has(key) || undefined}
              className={`-mx-2 rounded-md px-2 ${matched.has(key) ? "bg-success/10" : ""}`}
            >
              {"  "}
              <span className={matched.has(key) ? "text-success" : "text-foreground/80"}>
                {JSON.stringify(key)}
              </span>
              <span className="text-muted-foreground">: </span>
              <span className="text-foreground">
                {JSON.stringify(value, null, 2).replace(/\n/g, "\n  ")}
              </span>
              {index < entries.length - 1 ? <span className="text-muted-foreground">,</span> : null}
            </div>
          ))}
          <span className="text-muted-foreground">{"}"}</span>
        </pre>
      )}
    </section>
  );
}
