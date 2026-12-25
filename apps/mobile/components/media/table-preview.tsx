import { useLingui } from "@lingui/react/macro";
import { tableDocument } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import * as Clipboard from "expo-clipboard";
import { useMemo } from "react";
import { Alert, I18nManager } from "react-native";
import type { PreviewContent } from "../../lib/artifacts/artifact-preview";
import { useMobileTokens } from "../../lib/native/native";
import { SandboxedHtmlPreview } from "./sandboxed-html-preview";

export function TablePreview({ table }: { table: Extract<PreviewContent, { kind: "table" }> }) {
  const { t } = useLingui();
  const colors = useMobileTokens();
  const html = useMemo(
    () => tableDocument({ ...table, colors, rtl: I18nManager.isRTL }),
    [table, colors],
  );
  return (
    <SandboxedHtmlPreview
      html={html}
      background={colors.background}
      onMessage={(data) => {
        const value: string = JSON.parse(data);
        Alert.alert("", value, [
          { text: t`Close`, style: "cancel" },
          {
            text: t`Copy cell`,
            onPress: () => void bestEffort("Copy cell", Clipboard.setStringAsync(value)),
          },
        ]);
      }}
    />
  );
}
