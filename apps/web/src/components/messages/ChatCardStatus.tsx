import { cn } from "@rakazo/ui-web";
import { Check } from "lucide-react";
import type { ReactNode } from "react";

/** Shared settled or inactive footer line for interactive chat cards. */
export function ChatCardStatus({
  checked = false,
  className,
  children,
}: {
  checked?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "mt-3.5 flex items-center gap-1.5 text-body font-medium text-muted-foreground",
        className,
      )}
    >
      {checked ? <Check aria-hidden className="size-4" /> : null}
      {children}
    </div>
  );
}
