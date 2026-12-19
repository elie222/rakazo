// @vitest-environment jsdom

import { deferred } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mermaid = {
  initialize: vi.fn(),
  parse: vi.fn(async () => true),
  render: vi.fn(async () => ({ svg: '<svg viewBox="0 0 10 20"/>' })),
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.resetAllMocks();
  mermaid.parse.mockResolvedValue(true);
  mermaid.render.mockResolvedValue({ svg: '<svg viewBox="0 0 10 20"/>' });
});

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock("mermaid");
});

describe("Mermaid render timeout", () => {
  it("times out a hung load and lets the next diagram load and render", async () => {
    const loadGate = deferred();
    const loadStarted = deferred();
    vi.doMock("mermaid", async () => {
      loadStarted.resolve();
      await loadGate.promise;
      return { default: mermaid };
    });
    const { renderMermaidImage, MERMAID_RENDER_TIMEOUT_MS } = await import("./mermaid.web");
    const stuck = renderMermaidImage("graph LR; A-->B", "dark");
    await loadStarted.promise;
    await vi.advanceTimersByTimeAsync(MERMAID_RENDER_TIMEOUT_MS);
    await expect(stuck).resolves.toBeNull();
    expect(mermaid.render).not.toHaveBeenCalled();

    loadGate.resolve();
    await expect(renderMermaidImage("graph LR; B-->C", "dark")).resolves.toMatchObject({
      width: 10,
      height: 20,
    });
    // The timed-out source is retried too, rather than remembered as invalid.
    await expect(renderMermaidImage("graph LR; A-->B", "dark")).resolves.toMatchObject({
      width: 10,
      height: 20,
    });
    expect(mermaid.render).toHaveBeenCalledTimes(2);
  });
});
