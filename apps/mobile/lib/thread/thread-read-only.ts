import { createContext, useContext } from "react";

export const ThreadReadOnlyContext = createContext(false);
export const ThreadViewerContext = createContext<string | null>(null);
export function useThreadReadOnly() {
  return useContext(ThreadReadOnlyContext);
}
