import { Trans, useLingui } from "@lingui/react/macro";
import { isPointAccelerator } from "@rakazo/contracts";
import { Button, Kbd, KbdGroup } from "@rakazo/ui-web";
import { useState } from "react";

export const POINT_SETTINGS_KEY = ["desktop", "pointAskSettings"] as const;

export function acceleratorFromKey(
  event: Pick<KeyboardEvent, "code" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">,
  apple: boolean,
): string | null {
  const key = /^(?:Key|Digit)(\w)$/.exec(event.code)?.[1] ?? event.code.replace(/^Arrow/, "");
  const accelerator = [
    event.metaKey && (apple ? "Command" : "Super"),
    event.ctrlKey && "Control",
    event.altKey && "Alt",
    event.shiftKey && "Shift",
    key,
  ]
    .filter(Boolean)
    .join("+");
  return isPointAccelerator(accelerator) ? accelerator : null;
}

export function keyLabels(accelerator: string, apple: boolean) {
  const mac: Record<string, string> = {
    Command: "⌘",
    Control: "⌃",
    CommandOrControl: "⌘",
    Alt: "⌥",
    Option: "⌥",
    Shift: "⇧",
  };
  const other: Record<string, string> = {
    Control: "Ctrl",
    CommandOrControl: "Ctrl",
    Option: "Alt",
  };
  return accelerator.split("+").map((part) => (apple ? mac : other)[part] ?? part);
}

export function PointShortcut({
  apple,
  accelerator,
  pending,
  onChange,
}: {
  apple: boolean;
  accelerator: string;
  pending: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useLingui();
  const [recording, setRecording] = useState(false);
  const keys = keyLabels(accelerator, apple);
  return (
    <>
      <KbdGroup aria-hidden={recording}>
        {recording ? <Kbd>{t`Press keys…`}</Kbd> : keys.map((key) => <Kbd key={key}>{key}</Kbd>)}
      </KbdGroup>
      <Button
        variant="outline"
        size="sm"
        disabled={pending}
        aria-label={recording ? t`Press the new shortcut, or Esc to cancel` : undefined}
        onBlur={() => setRecording(false)}
        onClick={() => setRecording((on) => !on)}
        onKeyDown={(event) => {
          if (!recording || event.key === "Tab") return;
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "Escape") return setRecording(false);
          const accelerator = acceleratorFromKey(event.nativeEvent, apple);
          if (!accelerator) return;
          setRecording(false);
          onChange(accelerator);
        }}
        data-testid="point-ask-shortcut-change"
      >
        {recording ? <Trans>Cancel</Trans> : <Trans>Change</Trans>}
      </Button>
    </>
  );
}
