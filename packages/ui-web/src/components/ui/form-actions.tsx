import { cn } from "@rakazo/ui-web/lib/utils";
import type * as React from "react";

/**
 * The buttons that end a form or a record. A destructive action stands alone at the start, away
 * from the others; the rest gather at the end with the primary last, as in a dialog footer.
 */
function FormActions({
  destructive,
  className,
  children,
  ...props
}: React.ComponentProps<"div"> & { destructive?: React.ReactNode }) {
  return (
    <div
      data-slot="form-actions"
      className={cn("flex flex-wrap items-center gap-2", className)}
      {...props}
    >
      {destructive}
      <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
        {children}
      </div>
    </div>
  );
}

export { FormActions };
