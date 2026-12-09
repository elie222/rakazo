import { useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { Modal, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { native, useThemedStyles } from "../../lib/native/native";
import { SheetBar, SheetBarClose, SheetBarConfirm } from "./sheet-bar";

/** Shared pageSheet modal frame with cancel/confirm bar and safe-area insets. */
export function FormModalSheet({
  visible,
  title,
  confirmLabel,
  canConfirm,
  busy = false,
  onClose,
  onConfirm,
  children,
}: {
  visible: boolean;
  title: string;
  confirmLabel: string;
  canConfirm: boolean;
  busy?: boolean;
  onClose: () => void;
  onConfirm: () => void;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const styles = useThemedStyles(createStyles);
  const insets = useSafeAreaInsets();
  const handleClose = () => {
    if (!busy) onClose();
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={handleClose}
    >
      <View
        accessibilityViewIsModal
        style={[
          styles.sheet,
          {
            paddingTop: Platform.OS === "ios" ? 4 : insets.top + 4,
            paddingBottom: insets.bottom,
          },
        ]}
      >
        <SheetBar
          leading={<SheetBarClose label={t`Cancel`} disabled={busy} onPress={handleClose} />}
          trailing={
            <SheetBarConfirm
              label={confirmLabel}
              disabled={!canConfirm || busy}
              busy={busy}
              onPress={onConfirm}
            />
          }
        />
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Text accessibilityRole="header" style={styles.heading}>
            {title}
          </Text>
          {children}
        </ScrollView>
      </View>
    </Modal>
  );
}

function createStyles() {
  return StyleSheet.create({
    sheet: { flex: 1, backgroundColor: native.groupedPage },
    content: { paddingHorizontal: 16, paddingBottom: 32, gap: 16 },
    heading: {
      fontSize: 22,
      fontWeight: "600",
      color: native.label,
      paddingHorizontal: 4,
      paddingTop: 4,
    },
  });
}
