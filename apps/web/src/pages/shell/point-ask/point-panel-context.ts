import { createContext } from "react";
import type { pointPanelParts } from "./point-panel-parts";

type PointPanel = typeof pointPanelParts & {
  icons: ReadonlyMap<string, string>;
  since: number | null;
};

export const PointPanelContext = createContext<PointPanel | null>(null);
