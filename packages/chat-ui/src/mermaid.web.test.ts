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
  vi.doMock("mermaid", () => ({ default: mermaid }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock("mermaid");
});

describe("Mermaid render timeout", () => {
  it.each(["parse", "render"] as const)(
    "times out a hung %s, advances the queue, and does not cache the timeout",
    async (stage) => {
      const started = deferred();
      mermaid[stage].mockImplementationOnce(() => {
        started.resolve();
        return new Promise<never>(() => {});
      });
      const { renderMermaidImage, MERMAID_RENDER_TIMEOUT_MS } = await import("./mermaid.web");
      const stuck = renderMermaidImage("graph LR; A-->B", "dark");
      const next = renderMermaidImage("graph LR; B-->C", "dark");
      await started.promise;
      await vi.advanceTimersByTimeAsync(MERMAID_RENDER_TIMEOUT_MS);
      await expect(stuck).resolves.toBeNull();
      await expect(next).resolves.toMatchObject({ width: 10, height: 20 });
      await expect(renderMermaidImage("graph LR; A-->B", "dark")).resolves.toMatchObject({
        width: 10,
        height: 20,
      });
    },
  );
});
