import type { ScreenHeaderAction } from "./screen-header";

let recorded: ScreenHeaderAction | null = null;

/** Records a screen's trailing header button, for tests that render screens without a navigator. */
export function useScreenHeader({ action }: { title?: string; action?: unknown }) {
  recorded = (action as ScreenHeaderAction | null | undefined) ?? null;
}

/** The recorded header button as a button reads: disabled while busy, and a press then does nothing. */
export function headerButton(label: string) {
  const action = recorded;
  if (action?.label !== label) return undefined;
  const disabled = Boolean(action.disabled || action.busy);
  return {
    disabled,
    click: () => {
      if (!disabled) action.onPress();
    },
  };
}
