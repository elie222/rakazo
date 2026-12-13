import { Trans, useLingui } from "@lingui/react/macro";
import { useLinkPrompt } from "@rakazo/chat-ui/web";
import type { DiningBlock } from "@rakazo/contracts";
import { diningCardView } from "@rakazo/i18n/dining";
import { Button } from "@rakazo/ui-web";
import { ExternalLinkIcon } from "lucide-react";
import { useRef } from "react";

export function DiningBlockView({
  block,
  mention,
  onBook,
}: {
  block: DiningBlock;
  mention: string | undefined;
  onBook: (offer: { text: string; replaces: readonly string[] }) => void;
}) {
  const { t } = useLingui();
  const container = useRef<HTMLDivElement>(null);
  const dialog = useLinkPrompt(container);
  const card = diningCardView(block, mention);
  if (!card) return null;
  return (
    <div
      ref={container}
      className="w-full max-w-[520px] min-w-0 rounded-2xl bg-card p-4 outline outline-border -outline-offset-1"
    >
      <p className="mb-3 text-body text-muted-foreground">{card.heading}</p>
      <ul aria-label={t`Restaurants`} className="flex list-none flex-col divide-y divide-border">
        {card.venues.map((venue, index) => (
          <li key={index} className="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0">
            <span className="truncate text-heading3 font-semibold" dir="auto" title={venue.name}>
              {venue.name}
            </span>
            {venue.place && (
              <span className="break-all text-body text-muted-foreground" dir="auto">
                {venue.place}
              </span>
            )}
            <div className="flex flex-wrap gap-2">
              {venue.slots.map(({ time, label, draft }) => (
                <Button
                  key={time}
                  type="button"
                  variant="outline"
                  size="sm"
                  className="tabular-nums"
                  aria-label={label}
                  disabled={!draft}
                  onClick={() => draft && onBook({ text: draft, replaces: card.drafts })}
                >
                  {time}
                </Button>
              ))}
            </div>
            {venue.href && (
              <a
                href={venue.href}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 self-start text-body underline underline-offset-4 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <Trans>Open page</Trans>
                <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
              </a>
            )}
          </li>
        ))}
      </ul>
      {dialog}
    </div>
  );
}
