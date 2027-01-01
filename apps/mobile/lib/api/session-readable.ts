import type { AppStateStatus } from "react-native";

/**
 * Resolves once `readable` finds the saved session readable, or the app is on screen. A call can
 * launch the app on a locked phone whose storage is still closed, and starting then would look
 * signed out.
 */
export async function untilSessionReadable(
  readable: () => Promise<boolean>,
  currentState: () => string | null | undefined,
  subscribe: (listener: (state: AppStateStatus) => void) => () => void,
): Promise<void> {
  if (currentState() === "active") return;
  let onScreen: (() => void) | undefined;
  const shown = new Promise<void>((resolve) => {
    onScreen = resolve;
  });
  const unsubscribe = subscribe((state) => {
    if (state === "active") onScreen?.();
  });
  try {
    if ((await readable()) || currentState() === "active") return;
    await shown;
  } finally {
    unsubscribe();
  }
}
