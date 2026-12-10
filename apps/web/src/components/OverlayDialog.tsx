import { useLingui } from "@lingui/react/macro";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@rakazo/ui-web";
import { X } from "lucide-react";
import type { ReactNode } from "react";

type OverlaySize = "md" | "lg" | "xl" | "2xl";

/**
 * Standard shell for full-panel overlay dialogs (Models, Voice, Skills, Templates, etc.):
 * consistent header spacing, close button, and scrolling body.
 */
export function OverlayDialog({
  open = true,
  onClose,
  size = "xl",
  title,
  description,
  headerLeading,
  headerActions,
  headerBorder = false,
  banner,
  closeLabel,
  closeDisabled = false,
  contentClassName,
  headerClassName,
  bodyClassName,
  testId,
  children,
}: {
  open?: boolean;
  onClose: () => void;
  size?: OverlaySize;
  title: ReactNode;
  description?: ReactNode;
  headerLeading?: ReactNode;
  headerActions?: ReactNode;
  headerBorder?: boolean;
  banner?: ReactNode;
  closeLabel?: string;
  closeDisabled?: boolean;
  contentClassName?: string;
  headerClassName?: string;
  bodyClassName?: string;
  testId?: string;
  children: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen, details) => {
        if (nextOpen) return;
        if (closeDisabled) {
          details.cancel();
          return;
        }
        onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        size={size}
        data-testid={testId}
        {...(description ? {} : { "aria-describedby": undefined })}
        className={["bg-card", contentClassName].filter(Boolean).join(" ")}
      >
        <DialogHeader
          className={[
            "shrink-0 flex-row items-start justify-between gap-3 px-6 pt-6 sm:px-8 sm:pt-7",
            headerBorder && "border-b border-border/50 pb-4",
            headerClassName,
          ]
            .filter(Boolean)
            .join(" ")}
        >
          <div className="flex min-w-0 items-center gap-2">
            {headerLeading}
            <div className="min-w-0">
              <DialogTitle className="truncate text-heading2 font-medium text-foreground">
                {title}
              </DialogTitle>
              {description ? (
                <DialogDescription className="mt-1 truncate text-body text-muted-foreground">
                  {description}
                </DialogDescription>
              ) : null}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {headerActions}
            <DialogClose
              disabled={closeDisabled}
              render={<Button variant="ghost" size="icon-sm" aria-label={closeLabel ?? t`Close`} />}
            >
              <X />
            </DialogClose>
          </div>
        </DialogHeader>
        {banner}
        <div
          className={["rk-scroll min-h-0 flex-1 overflow-y-auto px-6 py-6 sm:px-8", bodyClassName]
            .filter(Boolean)
            .join(" ")}
        >
          {children}
        </div>
      </DialogContent>
    </Dialog>
  );
}
