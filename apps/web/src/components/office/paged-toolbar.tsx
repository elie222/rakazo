import { useLingui } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { PanelLeft, PanelLeftClose } from "lucide-react";
import { IconTooltip } from "../IconTooltip";
import type { PageUnit } from "./page-navigator";
import { PageNavigator } from "./page-navigator";

/** The bar above a paged file: the thumbnails' switch at the start, the page picker centred. */
export function PagedToolbar({
  page,
  pageCount,
  unit,
  onPageChange,
  thumbnailsShown,
  onToggleThumbnails,
}: {
  page: number;
  pageCount: number;
  unit: PageUnit;
  onPageChange: (page: number) => void;
  thumbnailsShown: boolean;
  onToggleThumbnails: () => void;
}) {
  const { t } = useLingui();
  const label = thumbnailsShown ? t`Hide thumbnails` : t`Show thumbnails`;
  return (
    <div className="grid shrink-0 grid-cols-[1fr_auto_1fr] items-center border-b border-border px-2 py-1">
      <IconTooltip label={label}>
        <Button
          variant="ghost"
          size="icon"
          aria-label={label}
          aria-pressed={thumbnailsShown}
          className="justify-self-start"
          onClick={onToggleThumbnails}
        >
          {thumbnailsShown ? (
            <PanelLeftClose className="rtl:rotate-180" aria-hidden="true" />
          ) : (
            <PanelLeft className="rtl:rotate-180" aria-hidden="true" />
          )}
        </Button>
      </IconTooltip>
      <PageNavigator page={page} pageCount={pageCount} unit={unit} onPageChange={onPageChange} />
    </div>
  );
}
