import type { PointSourceBlock } from "@rakazo/contracts";
import { Disclosure } from "@rakazo/ui-web";
import { MousePointer2 } from "lucide-react";
import { use } from "react";
import { PointPanelContext } from "./point-panel-context";

export function PointSourceCard({ block }: { block: PointSourceBlock }) {
  if (use(PointPanelContext)) return null;
  const detail = [
    block.text,
    block.context,
    block.windowTitle,
    block.pageTitle,
    block.pageUrl,
  ].filter(Boolean);
  const summary = (
    <span className="flex min-w-0 items-center gap-1.5 text-body-sm text-muted-foreground">
      <MousePointer2 aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="max-w-1/2 truncate font-medium text-foreground" dir="auto">
        {block.app}
      </span>
      <span className="truncate" dir="auto">
        {block.label}
      </span>
    </span>
  );
  return (
    <div className="flex justify-end">
      <div className="max-w-full rounded-xl border border-border px-3 py-1.5">
        {detail.length ? (
          <Disclosure summary={summary} contentClassName="pt-1">
            {detail.map((line, index) => (
              <p
                key={index}
                className="m-0 whitespace-pre-wrap wrap-anywhere text-body-sm text-muted-foreground"
                dir="auto"
              >
                {line}
              </p>
            ))}
          </Disclosure>
        ) : (
          summary
        )}
      </div>
    </div>
  );
}
