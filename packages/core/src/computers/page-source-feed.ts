const MAX_BACKOFF_MS = 60 * 60_000;
/** Ticks come about one interval apart; one a little early still counts. */
const EARLY_TICK = 0.9;
/** Reasons a retry cannot fix, so signals are ignored until the reader refreshes by hand. */
const FINAL_ERRORS: ReadonlySet<string> = new Set(["not_connected", "forbidden"]);

/**
 * What a host keeps for one live source it re-reads when the server signals. The server ticks at
 * the declared interval; the host decides which ticks to act on. Ignoring a tick is not polling:
 * nothing here schedules a read. After errors, ticks are skipped so the source is read at most
 * every `interval * 2 ** failures`, which never exceeds the larger of the declared interval and
 * an hour, and never drops below the declared interval.
 */
export function createPageSourceFeed(now: () => number = Date.now) {
  let failures = 0;
  let stopped = false;
  let reading = 0;
  let sequence = 0;
  let lastAt = 0;
  return {
    /** A read has begun. One the page asked for clears a stop; a tick's does not. */
    begin(askedByPage: boolean) {
      if (askedByPage) stopped = false;
      reading += 1;
      lastAt = now();
      const started = ++sequence;
      return () => started === sequence;
    },
    /** A read was discarded (page left or stopped); release its slot without changing failure state. */
    cancel() {
      reading = Math.max(0, reading - 1);
    },
    end(error?: string) {
      reading = Math.max(0, reading - 1);
      if (error === undefined) {
        failures = 0;
        stopped = false;
      } else {
        failures += 1;
        stopped = FINAL_ERRORS.has(error);
      }
    },
    /** Whether a tick that arrives now should be read: visible, not read lately, not stopped. */
    acts(everySeconds: number, hidden: boolean) {
      if (hidden || stopped || reading > 0) return false;
      const every = everySeconds * 1000;
      const gap = Math.min(every * 2 ** failures, Math.max(every, MAX_BACKOFF_MS));
      return now() - lastAt >= gap * EARLY_TICK;
    },
  };
}

type SourceFrame = { type: string; everySeconds?: number };

/**
 * What a host keeps for the live sources of one open page: it reads a source as its viewer, and
 * follows the server's signals for it so each tick it acts on reads again and passes the reading
 * to the page. The three hosts share this; each brings only how it reads and how it follows the
 * server's stream. Nothing here schedules a read, and a reading that lands once the page is no
 * longer `current` is dropped.
 */
export function createPageSourceFollower<Reading extends object>(options: {
  read: (id: string) => Promise<Reading>;
  /**
   * Follows the server's stream for one source until the returned function is called. Calls
   * `onEnded` if the stream ends for good (a refusal), so a later read can follow again.
   */
  follow: (id: string, onFrame: (frame: SourceFrame) => void, onEnded: () => void) => () => void;
  current: () => boolean;
  hidden: () => boolean;
}) {
  const follows = new Map<string, () => void>();
  const feeds = new Map<string, ReturnType<typeof createPageSourceFeed>>();
  let generation = 0;
  const feedOf = (id: string) => {
    const feed = feeds.get(id) ?? createPageSourceFeed();
    feeds.set(id, feed);
    return feed;
  };
  const errorOf = (reading: object) =>
    "error" in reading && typeof reading.error === "string" ? reading.error : undefined;
  const read = async (id: string): Promise<Reading | { error: "failed" }> => {
    const reading = await options.read(id);
    return options.current() ? reading : { error: "failed" };
  };
  return {
    /** Stops following every source; reading afterwards follows again. */
    stop() {
      generation += 1;
      for (const stop of follows.values()) stop();
      follows.clear();
      feeds.clear();
    },
    /**
     * The page's own read. Given `push`, the source is also followed, and each reading a tick
     * causes goes to `push`.
     */
    read(id: string, push?: (reading: Reading | { error: "failed" }) => void) {
      const feed = feedOf(id);
      const latest = feed.begin(true);
      const reading = read(id);
      const finish = (error?: string) => (latest() ? feed.end(error) : feed.cancel());
      void reading.then(
        (result) => finish(errorOf(result)),
        () => finish("failed"),
      );
      if (push && !follows.has(id)) {
        const followGeneration = generation;
        let ended = false;
        const stopFollow = options.follow(
          id,
          (frame) => {
            if (
              ended ||
              generation !== followGeneration ||
              frame.type !== "tick" ||
              !options.current()
            )
              return;
            if (!feed.acts(frame.everySeconds ?? 60, options.hidden())) return;
            // A manual refresh can overtake a slow tick on this same stream.
            const latestTick = feed.begin(false);
            void options.read(id).then(
              (result) => {
                if (!latestTick() || !options.current() || generation !== followGeneration) {
                  feed.cancel();
                  return;
                }
                feed.end(errorOf(result));
                push(result);
              },
              () => {
                if (!latestTick() || !options.current() || generation !== followGeneration) {
                  feed.cancel();
                  return;
                }
                feed.end("failed");
              },
            );
          },
          () => {
            if (ended || generation !== followGeneration) return;
            ended = true;
            follows.delete(id);
          },
        );
        // stop() may have run before follow returned its cleanup function.
        if (generation !== followGeneration) stopFollow();
        else if (!ended) follows.set(id, stopFollow);
      }
      return reading;
    },
  };
}
