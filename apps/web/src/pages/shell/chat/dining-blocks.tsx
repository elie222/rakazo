import { Trans, useLingui } from "@lingui/react/macro";
import { useLinkPrompt } from "@rakazo/chat-ui/web";
import type { DiningBlock } from "@rakazo/contracts";
import { productLinkHref } from "@rakazo/core";
import { bookTableText, diningHeading } from "@rakazo/i18n/dining";
import { Button } from "@rakazo/ui-web";
import { ExternalLinkIcon } from "lucide-react";
import { useRef } from "react";

export function DiningBlockView({
  block,
  onBook,
}: {
  block: DiningBlock;
  onBook: (text: string) => void;
}) {
  const { t, i18n } = useLingui();
  const container = useRef<HTMLDivElement>(null);
  const dialog = useLinkPrompt(container);
  return (
    <div
      ref={container}
      className="w-full max-w-[520px] min-w-0 rounded-2xl bg-card p-4 outline outline-border -outline-offset-1"
    >
      <p className="mb-3 text-body text-muted-foreground">{diningHeading(block, i18n.locale)}</p>
      <ul aria-label={t`Restaurants`} className="flex list-none flex-col divide-y divide-border">
        {block.venues.map((venue, index) => {
          const href = productLinkHref(venue.url);
          return (
            <li key={index} className="flex flex-col gap-1.5 py-3 first:pt-0 last:pb-0">
              <span className="truncate text-heading3 font-semibold" dir="auto" title={venue.name}>
                {venue.name}
              </span>
              <div className="flex flex-wrap gap-2">
                {venue.times.map((time) => (
                  <Button
                    key={time}
                    type="button"
                    variant="outline"
                    size="sm"
                    className="tabular-nums"
                    aria-label={t`Book ${time} at ${venue.name}`}
                    onClick={() => onBook(bookTableText(block, venue, time))}
                  >
                    {time}
                  </Button>
                ))}
              </div>
              {href && (
                <a
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 self-start text-body underline underline-offset-4 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  <Trans>Open page</Trans>
                  <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
                </a>
              )}
            </li>
          );
        })}
      </ul>
      {dialog}
    </div>
  );
}
