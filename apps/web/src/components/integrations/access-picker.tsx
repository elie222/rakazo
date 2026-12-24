import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@rakazo/ui-web";
import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { useId } from "react";

export function AccessPicker({
  label,
  summary,
  disabled,
  defaultOpen,
  children,
  testId,
}: {
  label: ReactNode;
  summary: ReactNode;
  disabled?: boolean;
  defaultOpen?: boolean;
  children: ReactNode;
  testId: string;
}) {
  const labelId = useId();
  const valueId = useId();
  return (
    <div data-testid={testId} className="flex min-w-0 items-center gap-1 text-label">
      <span id={labelId} className="shrink-0 text-muted-foreground">
        {label}
      </span>
      <DropdownMenu defaultOpen={defaultOpen}>
        <DropdownMenuTrigger
          render={
            <Button
              aria-labelledby={`${labelId} ${valueId}`}
              variant="ghost"
              size="xs"
              disabled={disabled}
              className="min-w-0 gap-1 px-1.5 text-label font-normal text-foreground"
            />
          }
        >
          <span id={valueId} className="flex min-w-0 items-center gap-1">
            {summary}
          </span>
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56">
          {children}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
