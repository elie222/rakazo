import { cn } from "@rakazo/ui-web/lib/utils";
import type * as React from "react";

/**
 * The buttons that end a form or a record. A destructive action stands alone at the start, away
 * from the others; the rest gather with the primary last, at the end by default.
 */
function FormActions({
  align = "end",
  destructive,
  className,
  children,
  ...props
}: React.ComponentProps<"div"> & { align?: "center" | "end"; destructive?: React.ReactNode }) {
  return (
    <div
      data-slot="form-actions"
      className={cn("flex flex-wrap items-center gap-2", className)}
      {...props}
    >
      {destructive}
      <div
        className={cn(
          "flex min-w-0 flex-wrap items-center gap-2",
          align === "center" ? "mx-auto justify-center" : "ms-auto justify-end",
        )}
      >
        {children}
      </div>
    </div>
  );
}

export { FormActions };
