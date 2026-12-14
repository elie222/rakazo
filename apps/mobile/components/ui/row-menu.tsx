import type { MenuAction } from "@expo/ui/community/menu";
import { MenuView } from "@expo/ui/community/menu";
import type { ReactNode } from "react";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { resolveMobileAppearance } from "../../lib/appearance/appearance";

/** A full-width row that opens a native menu when tapped. */
export function RowMenu({
  actions,
  onAction,
  disabled,
  children,
}: {
  actions: MenuAction[];
  onAction: (action: string) => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  // Native menu hosts size to their contents, so measure outside the host.
  const [width, setWidth] = useState<number>();
  return (
    <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)} style={styles.fullWidth}>
      <MenuView
        style={styles.fullWidth}
        actions={
          disabled
            ? actions.map((action) => ({
                ...action,
                attributes: { ...action.attributes, disabled: true },
              }))
            : actions
        }
        colorScheme={resolveMobileAppearance()}
        onPressAction={({ nativeEvent }) => onAction(nativeEvent.event)}
      >
        <View style={[styles.fullWidth, { width }]}>{children}</View>
      </MenuView>
    </View>
  );
}

const styles = StyleSheet.create({
  fullWidth: { alignSelf: "stretch" },
});
