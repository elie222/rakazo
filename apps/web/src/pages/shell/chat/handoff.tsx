import { DeferredMarkdownContext } from "@rakazo/chat-ui/web";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@rakazo/ui-web";
import { ArrowLeftRight, ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { use, useState } from "react";
import { SearchClosedHandoffs } from "./handoff-search";

/** Find needs rendered text, but a closed handoff must not fetch link icons or images. */
export function Handoff({
  label,
  children,
  actions,
}: {
  label: string;
  children: ReactNode;
  actions: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const searchable = use(SearchClosedHandoffs);
  return (
    <Collapsible onOpenChange={setOpen} className="w-full min-w-0">
      {/* Message actions sit beside the bubble like any other bot message, or beside the label without one. */}
      <div className="relative mx-auto w-fit max-w-full">
        <CollapsibleTrigger className="group flex min-h-8 max-w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-body-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
          <ArrowLeftRight aria-hidden size={14} className="shrink-0" />
          <span data-handoff-label="" className="wrap-anywhere">
            {label}
          </span>
          <ChevronDown
            aria-hidden
            size={14}
            className="shrink-0 transition-transform duration-150 group-data-panel-open:rotate-180 motion-reduce:transition-none"
          />
        </CollapsibleTrigger>
        {open && !children ? actions : null}
      </div>
      {/* Measure the disclosure immediately, before any deferred media loads. Without the height
          animation an open panel need not clip the actions beside its bubble. */}
      <CollapsibleContent
        data-handoff-body=""
        hiddenUntilFound
        className="transition-none data-open:overflow-visible"
      >
        {children && (open || searchable) ? (
          <div className="relative mx-auto mt-1 w-fit max-w-full">
            <div
              dir="auto"
              className="rounded-2xl bg-muted px-4 py-2.5 text-body-lg text-foreground"
            >
              <DeferredMarkdownContext value={!open && searchable}>
                {children}
              </DeferredMarkdownContext>
            </div>
            {open ? actions : null}
          </div>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  );
}
