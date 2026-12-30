const FRAME_MS = 1000 / 30;
const drawings = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

/**
 * Calls `draw` 30 times a second until the returned function stops it. Each step of SVG motion
 * redraws on the main thread, so working avatars skip display frames, and share one timer so
 * several on screen redraw in the same frame.
 */
export function drawWorkingAvatar(draw: () => void): () => void {
  draw();
  drawings.add(draw);
  timer ??= setInterval(() => {
    for (const each of drawings) each();
  }, FRAME_MS);
  return () => {
    drawings.delete(draw);
    if (drawings.size > 0) return;
    clearInterval(timer);
    timer = undefined;
  };
}
