import { afterEach, describe, expect, it, vi } from "vitest";
import { pluginShareBadges } from "./plugin-share-image.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("pluginShareBadges", () => {
  it("cancels the response body before throwing on non-OK HTTP responses", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("internal error"));
      },
      cancel,
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(pluginShareBadges("https://example.test/cards.json")).rejects.toThrow(
      "https://example.test/cards.json answered HTTP 500",
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
