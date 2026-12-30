import { createContext } from "react";

export type CartInput = { messageId: string; index: number; inCart: boolean };

export const ThreadCartContext = createContext<{
  entryId: (messageId: string, index: number) => string | undefined;
  set?: (input: CartInput) => void;
  buy?: (entryId: string) => void;
} | null>(null);
