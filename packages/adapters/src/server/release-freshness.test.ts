import { describe, expect, it, vi } from "vitest";
import { createReleaseFreshness } from "./release-freshness.js";

const REVISION = "a".repeat(40);
const RELEASED_AT = Date.parse("2026-12-02T12:00:00Z");

function github(builtAt: string, tag = "v0.18.0") {
  return vi.fn(async (url: string | URL | Request) =>
    String(url).endsWith("/releases/latest")
      ? Response.json({ tag_name: tag, published_at: new Date(RELEASED_AT).toISOString() })
      : Response.json({ committer: { date: builtAt } }),
  );
}

describe("createReleaseFreshness", () => {
  it("reports how many days a build is behind the latest release", async () => {
    const freshness = createReleaseFreshness({
      revision: REVISION,
      fetch: github("2026-11-11T12:00:00Z"),
    });
    await expect(freshness()).resolves.toEqual({ latestRelease: "v0.18.0", daysBehind: 21 });
  });

  it("stays quiet for a recent build", async () => {
    const freshness = createReleaseFreshness({
      revision: REVISION,
      fetch: github("2026-11-25T12:00:00Z"),
    });
    await expect(freshness()).resolves.toBeNull();
  });

  it("ignores a latest release that is not a stable version tag", async () => {
    const freshness = createReleaseFreshness({
      revision: REVISION,
      fetch: github("2026-10-01T12:00:00Z", "android"),
    });
    await expect(freshness()).resolves.toBeNull();
  });

  it("never looks up a build without a full commit", async () => {
    const fetch = github("2026-10-01T12:00:00Z");
    await expect(createReleaseFreshness({ revision: "unknown", fetch })()).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("remembers a failed lookup instead of retrying on every page view", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    let now = RELEASED_AT;
    const freshness = createReleaseFreshness({ revision: REVISION, fetch, now: () => now });
    await expect(freshness()).resolves.toBeNull();
    await expect(freshness()).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
    now += 7 * 60 * 60 * 1000;
    await freshness();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("cancels the response body on a non-2xx response", async () => {
    const cancel = vi.fn();
    const fetch = vi.fn(async () => new Response(new ReadableStream({ cancel }), { status: 502 }));
    const freshness = createReleaseFreshness({ revision: REVISION, fetch });
    await expect(freshness()).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledTimes(2);
  });
});
