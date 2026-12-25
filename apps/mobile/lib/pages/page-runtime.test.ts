import { afterEach, describe, expect, it, vi } from "vitest";
import { saveServerHeaders } from "../api/server-headers";
import { loadPageRuntime } from "./page-runtime";

describe("loadPageRuntime", () => {
  afterEach(async () => {
    await saveServerHeaders("https://proxy.example.test", {});
  });
  it("shares one fetch per server at a time and retries after a failed fetch", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("down", { status: 503 }))
      .mockResolvedValueOnce(new Response("runtime-a"))
      .mockResolvedValueOnce(new Response("runtime-b"));
    await expect(loadPageRuntime("https://one.example.test", fetcher)).rejects.toThrow("503");
    const [first, again] = [
      loadPageRuntime("https://one.example.test", fetcher),
      loadPageRuntime("https://one.example.test/", fetcher),
    ];
    await expect(first).resolves.toBe("runtime-a");
    await expect(again).resolves.toBe("runtime-a");
    await expect(loadPageRuntime("http://192.168.1.20:5173", fetcher)).resolves.toBe("runtime-b");
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "https://one.example.test/api/v1/assets/page-runtime.js",
      "https://one.example.test/api/v1/assets/page-runtime.js",
      "http://192.168.1.20:5173/api/v1/assets/page-runtime.js",
    ]);
  });

  it("revalidates with the server on each use, so an upgraded server's kit is picked up", async () => {
    const base = "https://upgrade.example.test";
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("kit-v1", { headers: { etag: '"v1"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304, headers: { etag: '"v1"' } }))
      .mockResolvedValueOnce(new Response("kit-v2", { headers: { etag: '"v2"' } }));
    await expect(loadPageRuntime(base, fetcher)).resolves.toBe("kit-v1");
    await expect(loadPageRuntime(base, fetcher)).resolves.toBe("kit-v1");
    await expect(loadPageRuntime(base, fetcher)).resolves.toBe("kit-v2");
    expect(fetcher.mock.calls.map(([, init]) => init?.headers)).toEqual([
      undefined,
      { "if-none-match": '"v1"' },
      { "if-none-match": '"v1"' },
    ]);
  });

  it("attaches configured server headers and blocks redirects through fetchServer", async () => {
    const base = "https://proxy.example.test";
    await saveServerHeaders(base, { "cf-access-client-id": "id-1" });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("kit-proxy", { headers: { etag: '"p1"' } }));

    await expect(loadPageRuntime(base, fetcher)).resolves.toBe("kit-proxy");
    const [, init] = fetcher.mock.calls[0] ?? [];
    expect(new Headers(init?.headers).get("cf-access-client-id")).toBe("id-1");
    expect(init?.redirect).toBe("error");
  });

  it("cancels response bodies on 304 and non-OK responses", async () => {
    const base = "https://cancel.example.test";
    const cancel304 = vi.fn().mockResolvedValue(undefined);
    const errorResponse = new Response("unavailable", { status: 503 });
    const cancel503 = vi.spyOn(errorResponse.body as ReadableStream, "cancel");
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("kit-v1", { headers: { etag: '"v1"' } }))
      .mockResolvedValueOnce({
        status: 304,
        ok: false,
        body: { cancel: cancel304 },
      } as unknown as Response)
      .mockResolvedValueOnce(errorResponse);

    await expect(loadPageRuntime(base, fetcher)).resolves.toBe("kit-v1");
    await expect(loadPageRuntime(base, fetcher)).resolves.toBe("kit-v1");
    expect(cancel304).toHaveBeenCalledTimes(1);

    await expect(loadPageRuntime(base, fetcher)).rejects.toThrow("503");
    expect(cancel503).toHaveBeenCalledTimes(1);
  });
});
