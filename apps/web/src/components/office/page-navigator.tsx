import { useLingui } from "@lingui/react/macro";
import { Button, OptionSelect } from "@rakazo/ui-web";
import { ChevronLeft, ChevronRight } from "lucide-react";

export type PageUnit = "page" | "slide";

/** Moves through a paged file: previous, a list of every page, next. */
export function PageNavigator({
  page,
  pageCount,
  unit,
  onPageChange,
}: {
  page: number;
  /** null when the file does not say how many pages it has. */
  pageCount: number | null;
  unit: PageUnit;
  onPageChange: (page: number) => void;
}) {
  const { t } = useLingui();
  const label = (n: number) => {
    if (unit === "slide") return pageCount ? t`Slide ${n} of ${pageCount}` : t`Slide ${n}`;
    return pageCount ? t`Page ${n} of ${pageCount}` : t`Page ${n}`;
  };
  return (
    <div className="flex items-center gap-1">
      <Button
        variant="ghost"
        size="icon"
        aria-label={unit === "slide" ? t`Previous slide` : t`Previous page`}
        disabled={page <= 1}
        onClick={() => onPageChange(page - 1)}
      >
        <ChevronLeft className="rtl:rotate-180" />
      </Button>
      {pageCount ? (
        <OptionSelect
          size="sm"
          className="w-auto min-w-36"
          aria-label={unit === "slide" ? t`Go to slide` : t`Go to page`}
          value={String(page)}
          options={Array.from({ length: pageCount }, (_, index) => ({
            value: String(index + 1),
            label: label(index + 1),
          }))}
          onValueChange={(value) => onPageChange(Number(value))}
        />
      ) : (
        <span className="px-2 text-body-sm text-muted-foreground tabular-nums">{label(page)}</span>
      )}
      <Button
        variant="ghost"
        size="icon"
        aria-label={unit === "slide" ? t`Next slide` : t`Next page`}
        disabled={pageCount !== null && page >= pageCount}
        onClick={() => onPageChange(page + 1)}
      >
        <ChevronRight className="rtl:rotate-180" />
      </Button>
    </div>
  );
}
