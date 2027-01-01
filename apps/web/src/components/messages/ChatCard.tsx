import { cn } from "@rakazo/ui-web";
import type { ComponentProps, ReactNode } from "react";
import { BuiCard } from "../ai/primitives";

// Fixed widths, so a fit-content message frame hugs the card and its actions sit beside it.
const cardWidth = {
  md: "w-md",
  lg: "w-lg",
  xl: "w-xl",
} as const;

/**
 * Shared borderless container for interactive chat cards (approvals, tool questions, drafts):
 * one padding rhythm and width tier so every card in the transcript feels like one family.
 */
export function ChatCard({
  size = "xl",
  className,
  ...props
}: ComponentProps<typeof BuiCard> & { size?: keyof typeof cardWidth }) {
  return (
    <BuiCard
      className={cn("min-w-0 max-w-full px-5 py-4", cardWidth[size], className)}
      {...props}
    />
  );
}

/** Quiet metadata header inside a `ChatCard` (optional leading icon, label, trailing action). */
export function ChatCardHeader({
  icon,
  label,
  action,
  className,
}: {
  icon?: ReactNode;
  label: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex items-center gap-2 text-body-sm font-medium text-muted-foreground",
        className,
      )}
    >
      {icon}
      <span>{label}</span>
      {action ? <div className="ms-auto flex shrink-0 items-center">{action}</div> : null}
    </div>
  );
}

/**
 * Canonical left-aligned action row for interactive chat cards: primary `default` button first,
 * secondary `outline` button beside it at default (32px) height.
 */
export function ChatCardActions({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("mt-3.5 flex flex-wrap items-center gap-2", className)}>{children}</div>
  );
}
