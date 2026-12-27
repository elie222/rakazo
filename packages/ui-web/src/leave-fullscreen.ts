import { bestEffort } from "@rakazo/logging/best-effort";

let leaving: Promise<void> | undefined;

/**
 * Ends fullscreen, also for a frame that asks for it again as it ends. The app takes the screen
 * first: that spends the click the frame could come back with, and Electron never finishes an
 * exit that a new request overtakes.
 */
export function leaveFullscreen(): Promise<void> {
  leaving ??= leave().finally(() => {
    leaving = undefined;
  });
  return leaving;
}

async function leave() {
  if (!document.fullscreenElement) return;
  await bestEffort("take the screen", document.documentElement.requestFullscreen());
  // Each exit ends one element's turn.
  while (document.fullscreenElement) await document.exitFullscreen();
}
