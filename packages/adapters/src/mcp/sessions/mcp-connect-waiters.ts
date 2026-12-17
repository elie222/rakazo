import { withAbort } from "@rakazo/core";

/** Each caller can leave immediately. Only the last caller leaving cancels the handshake. */
export class McpConnectWaiters {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private waiting = 0;

  async wait<T>(
    connecting: Promise<T>,
    signal: AbortSignal | undefined,
    retry: () => Promise<T>,
  ): Promise<T> {
    if (this.signal.aborted) {
      // A new caller arrived during teardown. Let the old transport close before replacing it.
      await withAbort(Promise.allSettled([connecting]), signal);
      return retry();
    }
    this.waiting++;
    try {
      return await withAbort(connecting, signal);
    } finally {
      this.waiting--;
      if (!this.waiting && signal?.aborted) this.controller.abort(signal.reason);
    }
  }
}
