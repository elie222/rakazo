import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { Download } from "lucide-react";
import type { ComponentProps } from "react";
import { IconTooltip } from "../IconTooltip";

/**
 * Saves the open page as a PDF through the browser's print dialog. Whatever surrounds the page
 * marks itself `data-page-print`, so only the page reaches the paper (styles.css).
 */
export function DownloadPdfButton({
  variant = "ghost",
  size,
  className,
  iconClassName = "size-4",
  labelClassName,
  tooltip,
}: {
  variant?: ComponentProps<typeof Button>["variant"];
  size?: ComponentProps<typeof Button>["size"];
  className?: string;
  iconClassName?: string;
  labelClassName?: string;
  /** Shown on hover/focus when the button is icon-only. */
  tooltip?: string;
}) {
  const { t } = useLingui();
  const button = (
    <Button
      variant={variant}
      size={size}
      className={className}
      title={
        tooltip
          ? undefined
          : t`Opens your browser's print dialog. Choose Save as PDF as the destination.`
      }
      onClick={() => window.print()}
    >
      <Download className={iconClassName} strokeWidth={1.75} />
      <span className={labelClassName}>
        <Trans>Download PDF</Trans>
      </span>
    </Button>
  );
  return tooltip ? <IconTooltip label={tooltip}>{button}</IconTooltip> : button;
}
