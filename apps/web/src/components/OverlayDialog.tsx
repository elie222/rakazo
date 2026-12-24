import { useLingui } from "@lingui/react/macro";
import {
  Button,
  cn,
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
  bodyClassName?: string;
  testId?: string;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const compact = size === "md";
  const insetX = compact ? "px-6" : "px-6 sm:px-8";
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
      >
        <DialogHeader
          className={cn(
            "shrink-0 flex-row items-start justify-between gap-3",
            insetX,
            compact
              ? headerBorder
                ? "border-b border-border/50 py-5"
                : "pt-6 pb-4"
              : cn("pt-6 sm:pt-7", headerBorder && "border-b border-border/50 pb-4"),
          )}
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
        {banner ? <div className={cn("shrink-0 pt-5", insetX)}>{banner}</div> : null}
        <div
          className={cn(
            "rk-scroll min-h-0 flex-1 overflow-y-auto",
            insetX,
            compact ? (headerBorder ? "py-5" : "pt-0 pb-6") : "py-6",
            bodyClassName,
          )}
        >
          {children}
        </div>
      </DialogContent>
    </Dialog>
  );
}
