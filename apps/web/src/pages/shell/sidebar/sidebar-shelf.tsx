import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  SectionHeading,
} from "@rakazo/ui-web";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";

/** A folded list at the bottom of the sidebar scroll area, such as Snoozed or Archived. */
export function SidebarShelf({
  title,
  count,
  children,
}: {
  title: ReactNode;
  count: number;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) contentRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [open]);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="flex flex-col">
      <SectionHeading variant="label">
        <CollapsibleTrigger className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 hover:bg-sidebar-accent">
          <span>{title}</span>
          <span className="flex items-center gap-1 tabular-nums">
            {count}
            <ChevronRight
              aria-hidden="true"
              className={`size-3.5 transition-transform ${open ? "rotate-90" : ""}`}
            />
          </span>
        </CollapsibleTrigger>
      </SectionHeading>
      <CollapsibleContent
        ref={contentRef}
        className="flex flex-col"
        onTransitionEnd={(event) => {
          if (open && event.propertyName === "height") {
            contentRef.current?.scrollIntoView?.({ block: "nearest" });
          }
        }}
      >
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}
