/**
 * Lets the API and the worker run in one process. Each ends its own shutdown with `endPart`
 * instead of `process.exit`, so the first to finish cannot cut the other one's drain short.
 */
const running = new Set<string>();

/** Call before starting the parts. A process that never calls it holds a single part. */
export function shareProcess(parts: readonly string[]): void {
  for (const part of parts) running.add(part);
}

export function processIsShared(): boolean {
  return running.size > 0;
}

/**
 * Exits once every part has ended. A part that failed also stops the others: half a server that
 * stays up would look healthy and never be restarted.
 */
export function endPart(part: string, code?: number): void {
  if (code) process.exitCode = code;
  running.delete(part);
  if (running.size === 0) process.exit();
  else if (code) process.emit("SIGTERM");
}
