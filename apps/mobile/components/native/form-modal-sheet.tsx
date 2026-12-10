import { useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { Modal, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSheetPadding } from "../../lib/layout/side-insets";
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
  const sheetPadding = useSheetPadding();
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
      <View accessibilityViewIsModal style={[styles.sheet, sheetPadding]}>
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
