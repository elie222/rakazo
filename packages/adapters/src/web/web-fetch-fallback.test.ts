import type {
  AdapterContext,
  WebFetchProvider,
  WebFetchResult,
  WebProvider,
} from "@autobots/adapter-kit";
import { WebProviderBusyError } from "@autobots/adapter-kit";
import { deferred } from "@autobots/core/test-async";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { describe, expect, it, vi } from "vitest";
import {
  rethrowWebProviderBusy,
  webWithFetchFallback,
  webWithProviderFallbacks,
} from "./web-fetch-fallback.js";
import { WebHttpError } from "./web-ssrf.js";

const context: AdapterContext = {
  operationId: "operation",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};

const page = (text: string): WebFetchResult => ({
  url: "https://example.test/page",
  title: "Page",
  text,
  truncated: false,
});

function providers(primaryFetch: WebProvider["fetch"]) {
  const primary: WebProvider = {
    describe: () => ({
      id: "remote",
      contractVersion: "1",
      adapterVersion: "0",
      capabilities: { search: true, fetch: true, readability: true },
    }),
    search: vi.fn(async () => []),
    fetch: vi.fn(primaryFetch),
  };
  const direct: WebFetchProvider = {
    describe: primary.describe,
    fetch: vi.fn(async () => page("direct")),
  };
  return { primary, direct };
}

describe("web fetch fallback", () => {
  it("reads the page directly when the provider is busy, and skips it while it asked to wait", async () => {
    let now = 1_000;
    const { primary, direct } = providers(async () => {
      throw new WebProviderBusyError("busy", { retryAfterMs: 10_000 });
    });
    const web = webWithFetchFallback(primary, direct, () => now);
    const request = { url: "https://example.test/page" };

    expect(await web.fetch(request, context)).toEqual(page("direct"));
    now += 9_999;
    expect(await web.fetch(request, context)).toEqual(page("direct"));
    expect(primary.fetch).toHaveBeenCalledTimes(1);

    now += 1;
    await web.fetch(request, context);
    expect(primary.fetch).toHaveBeenCalledTimes(2);
    expect(direct.fetch).toHaveBeenCalledTimes(3);
    expect(direct.fetch).toHaveBeenCalledWith(request, context);
  });

  it("waits a default time when the provider gave none, and never longer than the cap", async () => {
    let now = 0;
    let retryAfterMs: number | undefined;
    const { primary, direct } = providers(async () => {
      throw new WebProviderBusyError("busy", { retryAfterMs });
    });
    const web = webWithFetchFallback(primary, direct, () => now);
    const request = { url: "https://example.test/page" };

    await web.fetch(request, context);
    now = 30_000;
    await web.fetch(request, context);
    expect(primary.fetch).toHaveBeenCalledTimes(2);

    retryAfterMs = 24 * 60 * 60_000;
    now = 60_000;
    await web.fetch(request, context);
    now += 5 * 60_000;
    await web.fetch(request, context);
    expect(primary.fetch).toHaveBeenCalledTimes(4);
  });

  it("keeps the provider's answer and its other failures", async () => {
    const { primary, direct } = providers(async () => page("provider"));
    expect(
      await webWithFetchFallback(primary, direct).fetch({ url: "https://example.test" }, context),
    ).toEqual(page("provider"));

    const failing = providers(async () => {
      throw new Error("page not found");
    });
    await expect(
      webWithFetchFallback(failing.primary, failing.direct).fetch(
        { url: "https://example.test" },
        context,
      ),
    ).rejects.toThrow("page not found");
    expect(failing.direct.fetch).not.toHaveBeenCalled();
  });

  it("passes search and the description through", async () => {
    const { primary, direct } = providers(async () => page("provider"));
    const web = webWithFetchFallback(primary, direct);
    expect(web.describe().id).toBe("remote");
    await web.search({ query: "q" }, context);
    expect(primary.search).toHaveBeenCalledWith({ query: "q" }, context);
  });

  it("types only the HTTP answers that say to try later", () => {
    for (const status of [429, 503])
      expect(() => rethrowWebProviderBusy(new StreamableHTTPError(status, "later"))).toThrow(
        WebProviderBusyError,
      );
    const refused = new StreamableHTTPError(401, "no");
    expect(() => rethrowWebProviderBusy(refused)).toThrow(refused);
  });

  it("does not try a second search provider after the caller cancels", async () => {
    const controller = new AbortController();
    const first = providers(async () => page("first")).primary;
    const second = providers(async () => page("second")).primary;
    const cancelled = new Error("Request cancelled");
    first.search = async () => {
      controller.abort(cancelled);
      throw new WebProviderBusyError("busy");
    };
    const web = webWithProviderFallbacks([first, second], [first, second], second);
    await expect(web.search({ query: "q", signal: controller.signal }, context)).rejects.toBe(
      cancelled,
    );
    expect(second.search).not.toHaveBeenCalled();
  });

  it("discards a fallback page that finishes after the run is cancelled", async () => {
    const controller = new AbortController();
    const started = deferred();
    const reading = deferred<WebFetchResult>();
    const { primary } = providers(async () => {
      throw new WebProviderBusyError("Busy");
    });
    const direct = providers(() => {
      started.resolve();
      return reading.promise;
    }).primary;
    const web = webWithProviderFallbacks([primary], [primary, direct], direct);
    const pending = web.fetch(
      { url: "https://example.test/page" },
      { ...context, signal: controller.signal },
    );
    await started.promise;
    const cancelled = new Error("Run cancelled");
    controller.abort(cancelled);
    reading.resolve(page("late content"));
    await expect(pending).rejects.toBe(cancelled);
  });

  it("skips a timed-out remote page reader until its cooldown expires", async () => {
    let now = 1_000;
    const { primary, direct } = providers(async () => {
      throw new DOMException("Timed out", "TimeoutError");
    });
    const web = webWithProviderFallbacks([primary], [primary, direct], direct, () => now);
    const request = { url: "https://example.test/page" };
    expect(await web.fetch(request, context)).toEqual(page("direct"));
    now += 29_999;
    expect(await web.fetch(request, context)).toEqual(page("direct"));
    expect(primary.fetch).toHaveBeenCalledTimes(1);
    now += 1;
    await web.fetch(request, context);
    expect(primary.fetch).toHaveBeenCalledTimes(2);
  });

  it("honors the last provider's retry delay when all search providers are busy", async () => {
    const first = providers(async () => page("first")).primary;
    const last = providers(async () => page("last")).primary;
    first.search = vi.fn().mockRejectedValue(new WebProviderBusyError("First is busy"));
    const rateLimit = new WebProviderBusyError("Last is busy", { retryAfterMs: 12_000 });
    last.search = vi.fn().mockRejectedValue(rateLimit);
    let now = 1_000;
    const web = webWithProviderFallbacks([first, last], [first, last], last, () => now);
    await expect(web.search({ query: "q" }, context)).rejects.toBe(rateLimit);
    now += 7_000;
    await expect(web.search({ query: "q" }, context)).rejects.toMatchObject({
      retryAfterMs: 5_000,
    });
    expect(first.search).toHaveBeenCalledTimes(1);
    expect(last.search).toHaveBeenCalledTimes(1);
    now += 5_000;
    await expect(web.search({ query: "q" }, context)).rejects.toBe(rateLimit);
    expect(last.search).toHaveBeenCalledTimes(2);
  });

  it("returns the retry guidance when a page origin is the last attempt", async () => {
    const { primary } = providers(async () => {
      throw new WebProviderBusyError("Busy");
    });
    const error = new WebHttpError(429, 8_000);
    const direct = providers(async () => {
      throw error;
    }).primary;
    const web = webWithProviderFallbacks([primary], [primary, direct], direct);
    await expect(web.fetch({ url: "https://example.test/page" }, context)).rejects.toMatchObject({
      code: "WEB_PROVIDER_BUSY",
      cause: error,
      retryAfterMs: 8_000,
    });
  });

  it("skips the remote reader when the same provider's search is rate limited", async () => {
    const { primary, direct } = providers(async () => page("remote"));
    primary.search = vi.fn().mockRejectedValue(new WebProviderBusyError("Rate limited"));
    const backup = providers(async () => page("backup")).primary;
    const web = webWithProviderFallbacks([primary, backup], [primary, direct], direct);
    await web.search({ query: "q" }, context);
    expect(await web.fetch({ url: "https://example.test/page" }, context)).toEqual(page("direct"));
    expect(primary.fetch).not.toHaveBeenCalled();
  });
});
