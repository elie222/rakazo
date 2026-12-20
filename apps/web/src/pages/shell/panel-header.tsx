import { Button } from "@rakazo/ui-web";
import { X } from "lucide-react";
import type { ReactNode } from "react";

/** Fills what is left of the panel under the 62px row, for a body that scrolls inside itself. */
export const panelBodyFill = "h-[calc(100%-3.875rem)]";

/**
 * The top row of a right-hand panel. It stays at the top while the panel scrolls, so the panel's
 * scroll container carries no top padding of its own. From md up its 36px buttons sit on the
 * sidebar and chat header's centre line (8px plus 18px). The row is 62px tall at every width; the
 * scroll container's `scroll-pt-15.5` matches it, so focus never scrolls under the row.
 */
export function PanelHeader({
  actionsOnly = false,
  children,
}: {
  actionsOnly?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={`sticky top-0 z-10 -mx-5 flex items-center px-5 pt-3 pb-3.5 md:pt-2 md:pb-4.5 ${actionsOnly ? "pointer-events-none justify-end gap-2 *:pointer-events-auto" : "justify-between bg-background"}`}
    >
      {children}
    </div>
  );
}

export function ChatPanelHeader({
  children,
  closeLabel,
  onClose,
}: {
  children: ReactNode;
  closeLabel: string;
  onClose: () => void;
}) {
  return (
    <PanelHeader>
      <div className="flex min-w-0 items-center gap-2 text-body text-muted-foreground">
        {children}
      </div>
      <Button variant="floating" size="icon-lg" aria-label={closeLabel} onClick={onClose}>
        <X className="size-4.5" />
      </Button>
    </PanelHeader>
  );
}
