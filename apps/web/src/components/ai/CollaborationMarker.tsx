import { Trans, useLingui } from "@lingui/react/macro";
import type { BotAvatarSet } from "@rakazo/contracts";
import { splitPeerLabel } from "@rakazo/core";
import type { GroupAvatarMember } from "@rakazo/ui-web";
import { BotAvatar, GroupAvatar } from "@rakazo/ui-web";
import { ZapIcon } from "lucide-react";

export function CollaborationMarker({
  color,
  avatarSet,
  identity,
  label,
  peerName,
  onClick,
}: {
  color: string;
  avatarSet?: BotAvatarSet;
  identity: string;
  label: string;
  peerName: string;
  onClick: () => void;
}) {
  const parts = splitPeerLabel(label, peerName);
  return (
    <div className="flex min-w-0 max-w-full justify-center">
      <button
        type="button"
        data-testid="peer-receipt-chip"
        aria-label={label}
        onClick={onClick}
        className="inline-flex max-w-full items-center gap-1 rounded-full px-2.5 py-1 text-body-sm text-muted-foreground transition-colors hover:text-foreground/75 focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
      >
        {parts.before ? <span className="whitespace-pre-wrap">{parts.before}</span> : null}
        <BotAvatar avatarSet={avatarSet} color={color} identity={identity} size={16} />
        {parts.name ? (
          <span dir="auto" className="truncate font-medium">
            {parts.name}
          </span>
        ) : null}
        {parts.after ? <span className="whitespace-pre-wrap">{parts.after}</span> : null}
      </button>
    </div>
  );
}

/** A bot event sent from, or received in, this chat; opens the event's view. */
type EventMarkerPeer = { id: string; name: string; color: string; avatarSet?: BotAvatarSet };

/** How many receivers a sent event names before the rest fold into "+N". */
const NAMED_RECEIVERS = 3;

/**
 * An event in a bot's chat, with two places to click: the event itself opens the event view,
 * and each bot it passed between opens the conversation with that bot.
 */
export function EventMarker({
  direction,
  topic,
  peers,
  onOpenEvent,
  onOpenPeer,
}: {
  direction: "sent" | "received";
  topic: string;
  /** The sender for a received event; the bots it woke for a sent one. */
  peers: EventMarkerPeer[];
  onOpenEvent: () => void;
  onOpenPeer: (peer: EventMarkerPeer) => void;
}) {
  const { t, i18n } = useLingui();
  const named = peers.length > NAMED_RECEIVERS ? peers.slice(0, NAMED_RECEIVERS - 1) : peers;
  const more = peers.length - named.length;
  const eventButton = (
    <button
      type="button"
      data-testid="event-receipt-event"
      onClick={onOpenEvent}
      className="inline-flex min-w-0 items-center gap-1 rounded-full bg-muted/60 px-2 py-0.5 text-foreground/80 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
    >
      <ZapIcon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="truncate font-mono text-label">
        {direction === "sent" ? t`Sent ${topic}` : topic}
      </span>
    </button>
  );
  const peerButton = (peer: EventMarkerPeer) => (
    <button
      key={peer.id}
      type="button"
      data-testid="event-receipt-peer"
      title={t`Conversation with ${peer.name}`}
      onClick={() => onOpenPeer(peer)}
      className="inline-flex min-w-0 items-center gap-1 rounded-full px-1 py-0.5 font-medium underline-offset-4 transition-colors hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
    >
      <BotAvatar avatarSet={peer.avatarSet} color={peer.color} identity={peer.id} size={16} />
      <span dir="auto" className="truncate">
        {peer.name}
      </span>
    </button>
  );
  const moreButton = (
    <button
      key="more"
      type="button"
      onClick={onOpenEvent}
      className="rounded-full px-1 py-0.5 underline-offset-4 transition-colors hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
    >
      {t`${more} more`}
    </button>
  );
  // The locale's own list ("A, B and C"), with each name a button of its own.
  const items = [...named.map(peerButton), ...(more > 0 ? [moreButton] : [])];
  const parts = new Intl.ListFormat(i18n.locale || "en", { type: "conjunction" }).formatToParts(
    items.map((_, index) => String(index)),
  );
  const peerButtons = (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-y-0.5">
      {parts.map((part, index) =>
        part.type === "element" ? (
          items[Number(part.value)]
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the separators have no identity of their own.
          <span key={`sep-${index}`} className="whitespace-pre">
            {part.value}
          </span>
        ),
      )}
    </span>
  );
  return (
    <div
      data-testid="event-receipt-chip"
      className="flex min-w-0 max-w-full flex-wrap items-center justify-center gap-1 px-2.5 py-1 text-body-sm text-muted-foreground"
    >
      {peers.length === 0 ? (
        eventButton
      ) : direction === "sent" ? (
        <Trans>
          {eventButton} to {peerButtons}
        </Trans>
      ) : (
        <Trans>
          {eventButton} from {peerButtons}
        </Trans>
      )}
    </div>
  );
}

/** The working bot with what it is doing right now, such as its current tool call. */
export function ActiveBotGlyph({ bots, label }: { bots: GroupAvatarMember[]; label: string }) {
  return (
    <div role="status" className="flex min-h-10 min-w-0 items-center gap-2.5 px-1">
      <GroupAvatar members={bots} size={28} />
      <span
        key={label}
        dir="auto"
        className="block min-w-0 truncate text-body-lg text-muted-foreground animate-in fade-in-0 slide-in-from-bottom-1 duration-150 motion-reduce:animate-none"
      >
        <span className="text-shimmer">{label}</span>
      </span>
    </div>
  );
}
