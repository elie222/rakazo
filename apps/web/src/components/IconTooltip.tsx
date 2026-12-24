import { Tooltip, TooltipContent, TooltipTrigger } from "@rakazo/ui-web";
import type { ComponentProps, ReactElement } from "react";

/** Shows `label` beside an icon-only control on hover and focus; the control keeps its own accessible name. */
export function IconTooltip({
  label,
  side,
  openOnFocus = true,
  children,
}: {
  label: string;
  side?: ComponentProps<typeof TooltipContent>["side"];
  /** False for a control a dialog focuses as it opens: its tooltip would take the first Escape. */
  openOnFocus?: boolean;
  children: ReactElement;
}) {
  return (
    <Tooltip
      onOpenChange={(open, details) => {
        if (open && !openOnFocus && details.reason === "trigger-focus") details.cancel();
      }}
    >
      <TooltipTrigger render={children} />
      <TooltipContent side={side}>{label}</TooltipContent>
    </Tooltip>
  );
}
