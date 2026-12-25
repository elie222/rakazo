import { describe, expect, it, vi } from "vitest";
import { deferred } from "../primitives/async.test-support.js";
import { createPageSourceFeed, createPageSourceFollower } from "./page-source-feed.js";

function setup() {
  const clock = { at: 1_000_000 };
  return { clock, feed: createPageSourceFeed(() => clock.at) };
}

describe("a live source's feed", () => {
  it("acts on a tick one interval after the last read, and not before", () => {
    const { clock, feed } = setup();
    feed.begin(true);
    feed.end();
    clock.at += 10_000;
    expect(feed.acts(60, false)).toBe(false);
    clock.at += 50_000;
    expect(feed.acts(60, false)).toBe(true);
  });

  it("ignores ticks while hidden and while a read is in flight", () => {
    const { clock, feed } = setup();
    clock.at += 120_000;
    expect(feed.acts(60, true)).toBe(false);
    feed.begin(false);
    expect(feed.acts(60, false)).toBe(false);
    clock.at += 120_000;
    expect(feed.acts(60, false)).toBe(false);
    feed.end();
    expect(feed.acts(60, false)).toBe(true);
    expect(feed.acts(60, false)).toBe(true);
  });

  it("skips ticks after errors, doubling the gap", () => {
    const { clock, feed } = setup();
    for (let failure = 1; failure <= 3; failure++) {
      feed.begin(false);
      feed.end("failed");
      clock.at += 60_000 * (2 ** failure - 1);
      expect(feed.acts(60, false)).toBe(false);
      clock.at += 60_000;
      expect(feed.acts(60, false)).toBe(true);
    }
    feed.begin(false);
    feed.end();
    clock.at += 60_000;
    expect(feed.acts(60, false)).toBe(true);
  });

  it("never reads a slow source more often than it declares, however many errors", () => {
    const { clock, feed } = setup();
    const daily = 86_400;
    for (let index = 0; index < 8; index++) {
      feed.begin(false);
      feed.end("failed");
    }
    clock.at += 3_600_000;
    expect(feed.acts(daily, false)).toBe(false);
    clock.at += 86_400_000;
    expect(feed.acts(daily, false)).toBe(true);
  });

  it("caps the gap at an hour for a fast source", () => {
    const { clock, feed } = setup();
    for (let index = 0; index < 12; index++) {
      feed.begin(false);
      feed.end("failed");
    }
    clock.at += 3_500_000;
    expect(feed.acts(15, false)).toBe(true);
    clock.at -= 3_500_000 - 3_000_000;
    expect(feed.acts(15, false)).toBe(false);
  });

  it("stops on an error a retry cannot fix until the page asks again", () => {
    const { clock, feed } = setup();
    feed.begin(false);
    feed.end("not_connected");
    clock.at += 10 * 3_600_000;
    expect(feed.acts(60, false)).toBe(false);
    feed.begin(true);
    feed.end();
    clock.at += 60_000;
    expect(feed.acts(60, false)).toBe(true);
  });

  it("does not act on a tick while one of two overlapping reads is still in flight", () => {
    const { clock, feed } = setup();
    feed.begin(true);
    feed.begin(true);
    clock.at += 120_000;
    feed.end();
    expect(feed.acts(60, false)).toBe(false);
    feed.end();
    expect(feed.acts(60, false)).toBe(true);
  });
});

describe("a page's live-source follower", () => {
  function setup() {
    const opened: { id: string; end: () => void; stop: ReturnType<typeof vi.fn> }[] = [];
    const follower = createPageSourceFollower({
      read: async () => ({ value: 1 }),
      follow: (id, _onFrame, onEnded) => {
        const stop = vi.fn();
        opened.push({ id, end: onEnded, stop });
        return stop;
      },
      current: () => true,
      hidden: () => false,
    });
    return { opened, follower };
  }

  it("follows a source once while its stream is open", async () => {
    const { opened, follower } = setup();
    await follower.read("sales", () => {});
    await follower.read("sales", () => {});
    expect(opened).toHaveLength(1);
  });

  it("follows again on a later read once the stream has ended", async () => {
    const { opened, follower } = setup();
    await follower.read("sales", () => {});
    opened[0]!.end();
    await follower.read("sales", () => {});
    expect(opened).toHaveLength(2);
  });

  it("closes a stream if the page stops while it is opening", async () => {
    const close = vi.fn();
    const follower = createPageSourceFollower({
      read: async () => ({ value: 1 }),
      follow: () => {
        follower.stop();
        return close;
      },
      current: () => true,
      hidden: () => false,
    });
    await follower.read("sales", () => {});
    expect(close).toHaveBeenCalledOnce();
  });

  it("ignores an old stream ending after stop", async () => {
    const { opened, follower } = setup();
    await follower.read("sales", () => {});
    follower.stop();
    await follower.read("sales", () => {});
    opened[0]!.end();
    await follower.read("sales", () => {});
    expect(opened).toHaveLength(2);
  });

  it("follows again after a synchronous end", async () => {
    let syncCalls = 0;
    const syncFollower = createPageSourceFollower({
      read: async () => ({ value: 1 }),
      follow: (_id, _onFrame, onEnded) => {
        syncCalls += 1;
        if (syncCalls === 1) onEnded();
        return () => {};
      },
      current: () => true,
      hidden: () => false,
    });
    await syncFollower.read("sales", () => {});
    await syncFollower.read("sales", () => {});
    expect(syncCalls).toBe(2);
  });

  it("drops a tick reading that lands after the page is no longer current or stopped", async () => {
    let current = true;
    let onFrame: ((frame: { type: string; everySeconds?: number }) => void) | undefined;
    const pending: Array<(reading: { value: number }) => void> = [];
    const pushed: unknown[] = [];
    const follower = createPageSourceFollower({
      read: () => new Promise<{ value: number }>((resolve) => pending.push(resolve)),
      follow: (_id, frame) => {
        onFrame = frame;
        return () => {};
      },
      current: () => current,
      hidden: () => false,
    });

    const initial = follower.read("sales", (reading) => pushed.push(reading));
    pending.shift()!({ value: 1 });
    await initial;

    onFrame!({ type: "tick", everySeconds: 0 });
    expect(pending).toHaveLength(1);
    current = false;
    pending.shift()!({ value: 2 });
    await Promise.resolve();
    expect(pushed).toEqual([]);

    current = true;
    onFrame!({ type: "tick", everySeconds: 0 });
    expect(pending).toHaveLength(1);
    follower.stop();
    pending.shift()!({ value: 3 });
    await Promise.resolve();
    expect(pushed).toEqual([]);
  });

  it("keeps an unfinished page read from blocking or stopping a restarted feed", async () => {
    const old = deferred<{ error: string }>();
    const read = vi.fn(async (): Promise<object> => ({})).mockReturnValueOnce(old.promise);
    let tick!: () => void;
    const follower = createPageSourceFollower({
      read,
      follow: (_id, frame) => {
        tick = () => frame({ type: "tick", everySeconds: 0 });
        return () => {};
      },
      current: () => true,
      hidden: () => false,
    });

    const first = follower.read("sales", () => {});
    follower.stop();
    await follower.read("sales", () => {});
    tick();
    expect(read).toHaveBeenCalledTimes(3);
    old.resolve({ error: "not_connected" });
    await first;
    tick();
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("ignores an older manual read failing after a newer refresh succeeds", async () => {
    const old = deferred<{ error: string }>();
    const read = vi.fn(async (): Promise<object> => ({})).mockReturnValueOnce(old.promise);
    let tick!: () => void;
    const follower = createPageSourceFollower({
      read,
      follow: (_id, frame) => {
        tick = () => frame({ type: "tick", everySeconds: 0 });
        return () => {};
      },
      current: () => true,
      hidden: () => false,
    });
    const first = follower.read("sales", () => {});
    await follower.read("sales");
    old.resolve({ error: "not_connected" });
    await first;
    tick();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("drops a tick that resolves after a newer page refresh on the same stream", async () => {
    const old = deferred<{ value: number }>();
    const read = vi.fn(async () => ({ value: 1 }));
    let tick!: () => void;
    const push = vi.fn();
    const follower = createPageSourceFollower({
      read,
      follow: (_id, frame) => {
        tick = () => frame({ type: "tick", everySeconds: 0 });
        return () => {};
      },
      current: () => true,
      hidden: () => false,
    });
    await follower.read("sales", push);
    read.mockReturnValueOnce(old.promise);
    tick();
    read.mockResolvedValue({ value: 3 });
    expect(await follower.read("sales", push)).toEqual({ value: 3 });
    old.resolve({ value: 2 });
    await old.promise;
    expect(push).not.toHaveBeenCalled();
    tick();
    await Promise.resolve();
    expect(push).toHaveBeenCalledWith({ value: 3 });
  });

  it("does not clear a newer terminal stop when an older stale tick settles", async () => {
    const frames: Array<(frame: { type: string; everySeconds?: number }) => void> = [];
    const pending: Array<(reading: { value?: number; error?: string }) => void> = [];
    const pushed: unknown[] = [];
    const follower = createPageSourceFollower({
      read: () =>
        new Promise<{ value?: number; error?: string }>((resolve) => pending.push(resolve)),
      follow: (_id, frame) => {
        frames.push(frame);
        return () => {};
      },
      current: () => true,
      hidden: () => false,
    });

    const first = follower.read("sales", (reading) => pushed.push(reading));
    pending.shift()!({ value: 1 });
    await first;

    // Start a tick on generation 0, then stop and restart with a terminal error.
    frames[0]!({ type: "tick", everySeconds: 0 });
    const staleTick = pending.shift()!;
    follower.stop();

    const restarted = follower.read("sales", (reading) => pushed.push(reading));
    pending.shift()!({ error: "not_connected" });
    await restarted;

    // Resolving the old stale tick must not clear the terminal stop from the newer read.
    staleTick({ value: 2 });
    await Promise.resolve();
    frames[1]!({ type: "tick", everySeconds: 0 });
    expect(pending).toHaveLength(0);
    expect(pushed).toEqual([]);
  });
});
