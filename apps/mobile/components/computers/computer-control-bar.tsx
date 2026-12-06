import { useLingui } from "@lingui/react/macro";
import type { ComputerReleaseReason } from "@rakazo/contracts";
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import { useMobileTokens } from "../../lib/native/native";
import { GlassIconButton } from "../native/glass-icon-button";
import { NativeActionButton } from "../native/native-action-button";

const TARGET = 44;

/** Floats over the desktop while in control, and tucks away so it never has to cover it. */
export function ComputerControlBar({
  takeoverRequested,
  onRelease,
  onClose,
}: {
  takeoverRequested: boolean;
  onRelease: (reason?: ComputerReleaseReason) => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const [hidden, setHidden] = useState(false);
  const surface = { backgroundColor: tokens.background, borderColor: tokens.border };
  const actions: Array<{
    label: string;
    reason?: ComputerReleaseReason;
    primary: boolean;
    width: number;
  }> = takeoverRequested
    ? [
        { label: t`Skip`, reason: "skipped", primary: false, width: 84 },
        { label: t`I’m done`, reason: "done", primary: true, width: 84 },
      ]
    : [{ label: t`Exit control`, primary: true, width: 112 }];

  return (
    <View pointerEvents="box-none" style={styles.anchor}>
      {hidden ? (
        <View style={[styles.bar, surface]}>
          <GlassIconButton
            accessibilityLabel={t`Show controls`}
            onPress={() => setHidden(false)}
            ios="chevron.down"
            android="chevron-down"
            size={TARGET}
            iconSize={16}
          />
        </View>
      ) : (
        <View style={[styles.bar, surface]}>
          {actions.map((action) => (
            <NativeActionButton
              key={action.label}
              label={action.label}
              prominence={action.primary ? "primary" : "secondary"}
              size="compact"
              fill
              // SwiftUI sizes a filled compact button from these, which keeps the 44 point target.
              style={{ width: action.width, minHeight: TARGET }}
              onPress={() => onRelease(action.reason)}
            />
          ))}
          <GlassIconButton
            accessibilityLabel={t`Close computer`}
            onPress={onClose}
            ios="xmark"
            android="close"
            size={TARGET}
            iconSize={16}
          />
          <GlassIconButton
            accessibilityLabel={t`Hide controls`}
            onPress={() => setHidden(true)}
            ios="chevron.up"
            android="chevron-up"
            size={TARGET}
            iconSize={16}
          />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  anchor: { position: "absolute", top: 8, left: 8, right: 8, alignItems: "center" },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    padding: 4,
    borderRadius: 26,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
