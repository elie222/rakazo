import type { ReactNode } from "react";

/**
 * The top row of a right-hand panel. It stays at the top while the panel scrolls, so the panel's
 * scroll container carries no top padding of its own. From md up its 36px buttons sit on the
 * sidebar and chat header's centre line (8px plus 18px), and the row keeps its old total height.
 */
export function PanelHeader({
  align = "between",
  tall = false,
  children,
}: {
  align?: "between" | "end";
  /** The routine editor's row had 20px below it instead of 16px. */
  tall?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={`sticky top-0 z-10 -mx-5 flex items-center bg-background px-5 pt-3 md:pt-2 ${align === "end" ? "justify-end gap-2" : "justify-between"} ${tall ? "pb-4.5 md:pb-5.5" : "pb-3.5 md:pb-4.5"}`}
    >
      {children}
    </div>
  );
}
