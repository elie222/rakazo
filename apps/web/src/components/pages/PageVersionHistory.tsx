import { Trans, useLingui } from "@lingui/react/macro";
import { pageVersionTime } from "@rakazo/core";
import { Button, Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@rakazo/ui-web";
import { useInfiniteQuery } from "@tanstack/react-query";
import { History } from "lucide-react";
import { useState } from "react";
import { useSpaceQueries } from "../../lib/query/query";
import { errorText } from "../../lib/query/user-error";
import { IconTooltip } from "../IconTooltip";
import { Notice } from "../Notice";

/** The owner's earlier saved versions of a page; choosing one opens it read-only. */
export function PageVersionHistory({
  pageId,
  onSelect,
}: {
  pageId: string;
  onSelect: (version: number) => void;
}) {
  const { t, i18n } = useLingui();
  const queries = useSpaceQueries();
  const [open, setOpen] = useState(false);
  const versions = useInfiniteQuery({
    ...queries.pages.versions.infiniteOptions({
      input: (before: number | null) => ({ pageId, ...(before ? { before } : {}) }),
      initialPageParam: null as number | null,
      getNextPageParam: (page) => page.nextCursor,
    }),
    enabled: open,
  });
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <IconTooltip label={t`Version history`}>
        <PopoverTrigger
          aria-label={t`Version history`}
          render={<Button variant="floating" size="icon-lg" />}
        >
          <History className="size-4" strokeWidth={1.75} />
        </PopoverTrigger>
      </IconTooltip>
      <PopoverContent align="end" className="max-h-[75dvh] overflow-y-auto">
        <PopoverTitle>
          <Trans>Version history</Trans>
        </PopoverTitle>
        {versions.isError ? <Notice tone="error">{errorText(versions.error)}</Notice> : null}
        <ul>
          {versions.data?.pages
            .flatMap((page) => page.items)
            .map((item) => (
              <li key={item.version}>
                <button
                  type="button"
                  className="block w-full rounded-md p-2 text-left hover:bg-accent"
                  onClick={() => {
                    setOpen(false);
                    onSelect(item.version);
                  }}
                >
                  <span className="block text-body text-foreground">
                    {pageVersionTime(item.createdAt, i18n.locale)}
                  </span>
                  <span className="block truncate text-body-sm text-muted-foreground">
                    {item.title}
                  </span>
                </button>
              </li>
            ))}
        </ul>
        {versions.hasNextPage ? (
          <Button
            variant="outline"
            disabled={versions.isFetching}
            onClick={() => void versions.fetchNextPage({ cancelRefetch: false })}
          >
            <Trans>Show more</Trans>
          </Button>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
