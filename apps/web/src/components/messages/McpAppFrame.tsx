import type { MessageBlock } from "@rakazo/contracts";
import { cn } from "@rakazo/ui-web";
import type { ReactNode, Ref } from "react";
import { BuiCard } from "../ai/primitives";
import { SectionLoadFailed } from "../ErrorBoundary";

export const MIN_HEIGHT = 80;

// Reserve the full card, including a wrapping server name, before the transcript measures the reply.
export function McpAppFrame({
  block,
  ref,
  empty,
  failed,
  children,
}: {
  block: Extract<MessageBlock, { kind: "app" }>;
  ref?: Ref<HTMLDivElement>;
  empty?: boolean;
  failed?: boolean;
  children?: ReactNode;
}) {
  const bordered = block.prefersBorder !== false;
  return (
    <div
      ref={ref}
      className={cn("w-[552px] max-w-full", empty && "h-0 overflow-hidden")}
      inert={empty}
      data-testid="mcp-app"
    >
      <div className="mb-1.5 px-1 text-label text-muted-foreground" dir="auto">
        {block.server}
      </div>
      <BuiCard
        className={cn(
          "overflow-hidden",
          bordered ? "border border-border" : "rounded-none bg-transparent",
        )}
      >
        {children ?? (
          <div style={{ minHeight: MIN_HEIGHT * 2 }}>{failed ? <SectionLoadFailed /> : null}</div>
        )}
      </BuiCard>
    </div>
  );
}
