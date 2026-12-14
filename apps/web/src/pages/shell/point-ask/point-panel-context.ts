import type { ThreadMessage } from "@rakazo/contracts";
import { createContext } from "react";
import { isLiveMessage } from "../../../lib/composer/pending-send";

type PointPanel = {
  icons: ReadonlyMap<string, string>;
  since: number | null;
};

export const PointPanelContext = createContext<PointPanel | null>(null);

export function inPointExchange(message: Pick<ThreadMessage, "id" | "seq">, since: number | null) {
  return since === null || isLiveMessage(message) || message.seq >= since;
}
