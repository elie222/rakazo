import { useLingui } from "@lingui/react/macro";
import { Button, cn } from "@rakazo/ui-web";
import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";

/**
 * The top of a page opened inside Settings in place of a list: Back returns to where it came
 * from, so nothing opens a dialog over the Settings dialog.
 */
export function SettingsPageHeader({
  title,
  subtitle,
  leading,
  trailing,
  wrapTitle,
  onBack,
}: {
  title: string;
  subtitle?: ReactNode;
  leading?: ReactNode;
  /** An action for the whole page, at the end of the header. */
  trailing?: ReactNode;
  wrapTitle?: boolean;
  onBack: () => void;
}) {
  const { t } = useLingui();
  return (
    <div className={cn("flex items-center gap-3", wrapTitle && "max-sm:gap-1.5")}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={t`Back`}
        data-testid="settings-back"
        // The list was the focus before; the page starts from its way back.
        autoFocus
        className="-ms-2 shrink-0 text-muted-foreground"
        onClick={onBack}
      >
        <ArrowLeft className="rtl:rotate-180" />
      </Button>
      {leading}
      <div className="min-w-0">
        <h3
          data-testid="settings-page-title"
          className={cn(
            "text-body-lg font-medium text-foreground",
            wrapTitle ? "wrap-anywhere max-sm:text-body" : "truncate",
          )}
        >
          {title}
        </h3>
        {subtitle ? <p className="text-body-sm text-muted-foreground">{subtitle}</p> : null}
      </div>
      {trailing ? <div className="ms-auto shrink-0">{trailing}</div> : null}
    </div>
  );
}
