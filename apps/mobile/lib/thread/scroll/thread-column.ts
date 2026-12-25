import { createContext } from "react";

/** Horizontal geometry of the active chat column after side safe-area and split-pane insets. */
type ThreadColumnLayout = {
  columnWidth: number;
  insets: { left: number; right: number };
};

export const ThreadColumnLayoutContext = createContext<ThreadColumnLayout | null>(null);
