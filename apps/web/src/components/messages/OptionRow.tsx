import { Button, cn } from "@autobots/ui-web";
import type { ReactNode } from "react";

/** A lettered answer row for question cards; it only fills on hover, and its letter fills once chosen. */
export function OptionRow({
  letter,
  selected,
  dimmed,
  disabled,
  onClick,
  children,
}: {
  letter: string;
  selected?: boolean;
  dimmed?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      variant="ghost"
      disabled={disabled}
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        "-mx-2 h-auto w-[calc(100%+1rem)] min-w-0 justify-start gap-3 whitespace-normal px-2 py-2 text-start text-body-lg font-normal",
        (selected || dimmed) && "disabled:opacity-100",
        dimmed && "text-foreground/40",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "grid size-7 shrink-0 place-items-center rounded-md border border-border bg-muted text-body-sm text-muted-foreground",
          selected && "border-transparent bg-primary text-primary-foreground",
          dimmed && "bg-foreground/5 text-foreground/40",
        )}
      >
        {letter}
      </span>
      <span className="flex-1">{children}</span>
    </Button>
  );
}
