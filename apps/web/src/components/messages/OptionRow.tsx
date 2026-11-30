import { Button, cn } from "@rakazo/ui-web";
import { Check } from "lucide-react";
import type { ReactNode } from "react";

/** How a question's options look: open to pick, one chosen (the others gone), or closed without a choice. */
export type OptionState = "open" | "answered" | "dismissed";

/** A lettered answer row for question cards; it only fills on hover, and its letter fills once chosen. */
export function OptionRow({
  letter,
  selected,
  state,
  disabled,
  onClick,
  children,
}: {
  letter: string;
  selected?: boolean;
  state?: OptionState;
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
        selected && !state && "bg-accent disabled:opacity-100",
        state && state !== "open" && "disabled:opacity-100",
        selected && state && "bg-transparent",
        state === "dismissed" && "text-foreground/40",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "grid size-7 shrink-0 place-items-center rounded-md border border-border bg-muted text-body-sm text-muted-foreground",
          state === "answered" &&
            selected &&
            "border-transparent bg-primary text-primary-foreground",
          state === "dismissed" && "bg-foreground/5 text-foreground/40",
        )}
      >
        {letter}
      </span>
      <span className="flex-1">{children}</span>
      {selected && !state ? <Check aria-hidden className="text-muted-foreground" /> : null}
    </Button>
  );
}
