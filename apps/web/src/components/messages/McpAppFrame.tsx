import type { MessageBlock } from "@rakazo/contracts";
import { cn, Skeleton } from "@rakazo/ui-web";
import type { ReactNode, Ref } from "react";
import { BuiCard } from "../ai/primitives";

export const MCP_APP_LOADING_HEIGHT = 160;

/** An app's card, with its shape drawn until the app starts so the chat keeps room for it. */
export function McpAppFrame({
  block,
  ref,
  empty = false,
  loading = true,
  children = <div style={{ height: MCP_APP_LOADING_HEIGHT }} />,
}: {
  block: Extract<MessageBlock, { kind: "app" }>;
  ref?: Ref<HTMLDivElement>;
  empty?: boolean;
  loading?: boolean;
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
      <div className="mb-1.5 px-1 text-label text-muted-foreground wrap-anywhere">
        <span dir="auto">{block.server}</span>
      </div>
      <BuiCard
        className={cn(
          "relative overflow-hidden",
          bordered ? "border border-border" : "rounded-none bg-transparent",
        )}
      >
        {children}
        {loading ? (
          <div
            className={cn(
              "absolute inset-0 flex flex-col gap-3 p-4",
              bordered ? "bg-card" : "bg-background",
            )}
          >
            {/* The default fill is the card's own gray. */}
            <Skeleton className="h-5 w-2/5 bg-foreground/10 rounded-[6px] motion-reduce:animate-none" />
            <Skeleton className="flex-1 bg-foreground/10 rounded-sm motion-reduce:animate-none" />
          </div>
        ) : null}
      </BuiCard>
    </div>
  );
}
