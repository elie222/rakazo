/** Shared in-flight operation whose underlying work aborts only when every
 * waiting caller aborts, while each caller's await rejects on its own signal. */
export interface SharedOperation<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
}

/** Start a shared operation with an isolated AbortController and cleanup hook. */
export function startSharedOperation<T>(
  work: (signal: AbortSignal) => Promise<T>,
  cleanup: () => void,
): SharedOperation<T> {
  const controller = new AbortController();
  const op: SharedOperation<T> = {
    promise: undefined as unknown as Promise<T>,
    controller,
    waiters: 0,
  };
  op.promise = work(controller.signal).finally(cleanup);
  return op;
}

/** Await a shared operation while keeping the caller's AbortSignal independent. */
export async function awaitSharedOperation<T>(
  op: SharedOperation<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  signal?.throwIfAborted();
  op.waiters += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    op.waiters -= 1;
    if (op.waiters === 0) op.controller.abort(signal?.reason);
  };
  try {
    if (!signal) return await op.promise;
    return await new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        release();
        reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      op.promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  } finally {
    if (!released) {
      released = true;
      op.waiters -= 1;
    }
  }
}
