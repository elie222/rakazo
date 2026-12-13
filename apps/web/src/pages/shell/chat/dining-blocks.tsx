import { Trans, useLingui } from "@lingui/react/macro";
import { useTimeout } from "@rakazo/chat-ui/hooks";
import { RemoteImagesContext, remoteImageRenders, useLinkPrompt } from "@rakazo/chat-ui/web";
import type { DiningBlock, DiningSlot, DiningVenue } from "@rakazo/contracts";
import { bookTableText, diningDay, diningSlotLabel } from "@rakazo/i18n/dining";
import { Button } from "@rakazo/ui-web";
import { ExternalLinkIcon, StarIcon } from "lucide-react";
import { useContext, useRef, useState } from "react";
import { sendComposerText } from "../../../lib/composer/composer-draft";

/** The chip a tap just sent, so the card shows it is on its way. */
type Tapped = { venue: number; slot: string };

const slotKey = (slot: DiningSlot) => `${slot.date}|${slot.time}`;

function VenueRow({
  venue,
  date,
  tapped,
  onTap,
}: {
  venue: DiningVenue;
  date: string;
  tapped: string | null;
  onTap?: (slot: DiningSlot) => void;
}) {
  const { t, i18n } = useLingui();
  const loadRemote = useContext(RemoteImagesContext);
  const photo = venue.photo && remoteImageRenders(venue.photo, loadRemote, false);
  const meta = [venue.price ? "$".repeat(venue.price) : "", ...venue.categories]
    .filter(Boolean)
    .join(", ");
  return (
    <li className="flex gap-3 py-3 first:pt-0 last:pb-0">
      {photo && venue.photo ? (
        <img
          src={venue.photo}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className="size-16 shrink-0 rounded-xl bg-muted object-cover"
        />
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="truncate text-heading3 font-semibold" dir="auto" title={venue.name}>
            {venue.name}
          </span>
          {venue.rating !== undefined && (
            <span className="inline-flex items-center gap-0.5 text-body text-muted-foreground">
              <StarIcon className="size-3.5" aria-hidden="true" />
              <span>{venue.rating}</span>
              {venue.reviews !== undefined && <span>({venue.reviews})</span>}
            </span>
          )}
        </div>
        {meta && (
          <span className="truncate text-body text-muted-foreground" dir="auto">
            {meta}
          </span>
        )}
        {venue.address && (
          <span className="truncate text-body text-muted-foreground" dir="auto">
            {venue.address}
          </span>
        )}
        {venue.slots.length > 0 ? (
          <div className="flex flex-wrap gap-2 pt-1">
            {venue.slots.map((slot) => (
              <Button
                key={slotKey(slot)}
                type="button"
                variant="outline"
                size="sm"
                disabled={!onTap || tapped !== null}
                aria-busy={tapped === slotKey(slot)}
                onClick={() => onTap?.(slot)}
                className="tabular-nums"
              >
                {diningSlotLabel(slot, date, i18n.locale)}
              </Button>
            ))}
          </div>
        ) : (
          <span className="text-body text-muted-foreground">{t`No open times seen`}</span>
        )}
        {venue.url && (
          <a
            href={venue.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 self-start text-body underline underline-offset-4 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <Trans>Open page</Trans>
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
          </a>
        )}
      </div>
    </li>
  );
}

/** Restaurants the bot found, with the open times it saw as chips that send a booking request. */
export function DiningBlockView({
  block,
  tapped,
  onTap,
}: {
  block: DiningBlock;
  /** The chip a tap just sent; every chip waits until it clears. */
  tapped: Tapped | null;
  /** Absent where the reader cannot write in the chat. */
  onTap?: (venue: DiningVenue, slot: DiningSlot) => void;
}) {
  const { t, i18n } = useLingui();
  const container = useRef<HTMLDivElement>(null);
  const dialog = useLinkPrompt(container);
  const day = diningDay(block.date, i18n.locale);
  return (
    <div
      ref={container}
      data-testid="dining-card"
      className="w-full max-w-[520px] min-w-0 rounded-2xl bg-card p-4 outline outline-border -outline-offset-1"
    >
      <p className="mb-3 text-body text-muted-foreground" dir="auto">
        {t`Table for ${block.partySize}, ${day}`}
      </p>
      <ul aria-label={t`Restaurants`} className="flex list-none flex-col divide-y divide-border">
        {block.venues.map((venue, index) => (
          <VenueRow
            key={`${index}-${venue.name}`}
            venue={venue}
            date={block.date}
            tapped={tapped === null ? null : tapped.venue === index ? tapped.slot : ""}
            onTap={onTap && ((slot) => onTap(venue, slot))}
          />
        ))}
      </ul>
      {dialog}
    </div>
  );
}

/** How long a tapped chip shows as on its way before the card lets the person tap again. */
const TAPPED_MS = 15_000;

/** A dining card whose chips send one ordinary message asking the bot to book that table. */
export function DiningCard({ block, draftKey }: { block: DiningBlock; draftKey: string }) {
  const { i18n } = useLingui();
  const [tapped, setTapped] = useState<Tapped | null>(null);
  useTimeout(() => setTapped(null), tapped ? TAPPED_MS : null, tapped);
  return (
    <DiningBlockView
      block={block}
      tapped={tapped}
      onTap={(venue, slot) => {
        setTapped({ venue: block.venues.indexOf(venue), slot: slotKey(slot) });
        sendComposerText(
          draftKey,
          bookTableText({ venue: venue.name, partySize: block.partySize, slot }, i18n.locale),
        );
      }}
    />
  );
}
