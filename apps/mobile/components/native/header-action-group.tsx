import type { ReactNode } from "react";
import { View } from "react-native";

/** Horizontal row for multiple trailing header actions outside iOS 26. */
export function HeaderActionGroup({ children }: { children: ReactNode }) {
  return <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>{children}</View>;
}
