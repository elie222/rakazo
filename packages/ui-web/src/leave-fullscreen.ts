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
  // A refusal means there is no click left to spend, so either way the exit is next.
  await document.documentElement.requestFullscreen().then(exitAll, exitAll);
}

/** Each exit ends one element's turn. */
async function exitAll() {
  while (document.fullscreenElement) await document.exitFullscreen();
}
