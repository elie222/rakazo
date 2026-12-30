import { pageSourceErrorOf } from "@rakazo/contracts";
import { createPageSourceFollower, followStream } from "@rakazo/core";
import { errorCode } from "@rakazo/core/user-error";
import { captureApiRequestContext, rpc } from "../api/api";
import { pageSourceTicks } from "../api/api-live";
import {
  currentForeground,
  isForegroundState,
  subscribeAppState,
} from "../platform/app-foreground";

/**
 * One live reading of a page's source, as the person using this app. The page names only the
 * source; the server finds the tool in the saved page and runs it with this person's own apps.
 * Failures are reduced to a code, and nothing is kept: the next read asks again.
 */
export async function readPageSource(
  page: { id: string; version: number; viewerSpaceId?: string },
  sourceId: string,
  signal: AbortSignal,
): Promise<{ value: unknown; asOf: string } | { error: string }> {
  try {
    return await rpc(
      "pages/readSource",
      { pageId: page.id, version: page.version, sourceId },
      {
        signal,
        requestContext: page.viewerSpaceId
          ? await captureApiRequestContext(page.viewerSpaceId)
          : undefined,
      },
    );
  } catch (error) {
    return { error: pageSourceErrorOf(errorCode(error)) };
  }
}

type Reading = Awaited<ReturnType<typeof readPageSource>>;

/** How the app's foreground state reaches the reader; the app's own by default. */
type Foreground = {
  now: () => boolean;
  watch: (listener: (foreground: boolean) => void) => () => void;
};

const appForeground: Foreground = {
  now: currentForeground,
  watch: (listener) => subscribeAppState((state) => listener(isForegroundState(state))),
};

/**
 * The live-source reader of one open page screen, for as long as `signal` is not aborted. The
 * page's reads go through `readPageSource`; given `push`, the source is also followed on the
 * server's stream, and each signal the app acts on reads again and passes the reading to the
 * page. The stream is open only while the app is in the foreground. Nothing here schedules a read.
 */
export function createPageSourceReader(
  page: { id: string; version: number; viewerSpaceId?: string },
  signal: AbortSignal,
  options: {
    ticks?: typeof pageSourceTicks;
    foreground?: Foreground;
  } = {},
) {
  const ticks = options.ticks ?? pageSourceTicks;
  const foreground = options.foreground ?? appForeground;
  const follower = createPageSourceFollower({
    read: (id) => readPageSource(page, id, signal),
    follow: (id, onFrame, onEnded) => {
      let stop: (() => void) | undefined;
      let unwatch = () => {};
      const ended = () => {
        unwatch();
        onEnded();
      };
      const open = () =>
        followStream((opened) => Promise.resolve(ticks(page, id, opened)), onFrame, ended);
      if (foreground.now()) stop = open();
      unwatch = foreground.watch((visible) => {
        if (!visible) {
          stop?.();
          stop = undefined;
        } else stop ??= open();
      });
      return () => {
        unwatch();
        stop?.();
      };
    },
    current: () => !signal.aborted,
    hidden: () => !foreground.now(),
  });
  signal.addEventListener("abort", follower.stop, { once: true });
  return (id: string, push?: (reading: Reading) => void) => follower.read(id, push);
}
