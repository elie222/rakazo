import { t } from "@lingui/core/macro";
import type { Alert, KeyboardTypeOptions } from "react-native";

export function lengthLimitMessage(maxLength: number): string {
  return t`Use ${maxLength} characters or fewer`;
}

export function promptText(
  alert: Pick<typeof Alert, "prompt">,
  input: {
    title: string;
    message?: string;
    value: string;
    saveLabel?: string;
    keyboardType?: KeyboardTypeOptions;
    onSave: (value?: string) => void;
  },
) {
  alert.prompt(
    input.title,
    input.message,
    [
      { text: t`Cancel`, style: "cancel" },
      {
        text: input.saveLabel ?? t`Save`,
        isPreferred: true,
        onPress: input.onSave,
      },
    ],
    "plain-text",
    input.value,
    ...(input.keyboardType ? [input.keyboardType] : []),
  );
}
