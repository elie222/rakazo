import type { MiddlewareHandler } from "hono";

/**
 * Tracks handlers still running, and work they leave for after their answer, so shutdown can let
 * them finish before closing the database.
 */
export function trackInFlightRequests() {
  const pending = new Set<Promise<unknown>>();
  const track = (work: Promise<unknown>) => {
    pending.add(work);
    const done = () => pending.delete(work);
    work.then(done, done);
  };
  const middleware: MiddlewareHandler = async (_c, next) => {
    const handled = next();
    track(handled);
    await handled;
  };
  // A handler can leave work behind while it is being waited for.
  const settled = async (): Promise<PromiseSettledResult<unknown>[]> => {
    const results = await Promise.allSettled([...pending]);
    return pending.size ? settled() : results;
  };
  return { middleware, track, settled };
}
