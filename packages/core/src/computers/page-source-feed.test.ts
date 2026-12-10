import { describe, expect, it, vi } from "vitest";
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
});
