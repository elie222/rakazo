import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_MEMORY_RESPONSE_BYTES } from "../../../memory/memory-http.js";
import type { SupermemorySaveResponse } from "./supermemory-client.js";
import {
  deleteSupermemoryContainer,
  MAX_MEMORY_CONTENT_CHARS,
  MAX_RECALLED_MEMORIES,
  probeSupermemory,
  SUPERMEMORY_DELETE_FORBIDDEN_ERROR,
  saveSupermemoryMemory,
  saveSupermemoryMemoryToContainers,
  searchSupermemory,
  searchSupermemoryContainers,
} from "./supermemory-client.js";

const config = { baseUrl: "http://localhost:6767", apiKey: "sm_test_key" };

afterEach(() => vi.unstubAllGlobals());

describe("Supermemory request URLs", () => {
  const operations = [
    { method: "GET", path: "/namespaces?limit=1", request: probeSupermemory },
    {
      method: "POST",
      path: "/ns/fake%3Atag/search",
      request: (connection: typeof config) => searchSupermemory("query", "fake:tag", connection),
    },
    {
      method: "POST",
      path: "/ns/fake%3Atag/document",
      request: (connection: typeof config) => saveSupermemoryMemory("fact", "fake:tag", connection),
    },
    {
      method: "DELETE",
      path: "/ns/fake%3Atag",
      request: (connection: typeof config) => deleteSupermemoryContainer("fake:tag", connection),
    },
  ];

  it.each([
    "http://127.0.0.1:8123/internal-action#",
    "http://127.0.0.1:8123/internal-action#ignored",
    "http://127.0.0.1:8123/internal-action?",
    "http://127.0.0.1:8123/internal-action?action=delete",
    "http://fake:credential@localhost:6767",
    "file:///fake-memory",
  ])("rejects ambiguous base URLs before every transport call: %s", async (baseUrl) => {
    const fetchMock = vi.fn().mockImplementation(async () => Response.json({ results: [] }));
    vi.stubGlobal("fetch", fetchMock);
    for (const { request } of operations) {
      expect(await request({ ...config, baseUrl })).toMatchObject({ ok: false });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["", "/", "/memory", "/memory/"])(
    "preserves the base prefix and provider route for every method: %s",
    async (prefix) => {
      const fetchMock = vi.fn().mockImplementation(async () => Response.json({ results: [] }));
      vi.stubGlobal("fetch", fetchMock);
      for (const { request, method, path } of operations) {
        expect(await request({ ...config, baseUrl: `http://[::1]:6767${prefix}` })).toMatchObject({
          ok: true,
        });
        const [url, init] = fetchMock.mock.lastCall!;
        expect(url).toBe(`http://[::1]:6767${prefix.replace(/\/$/, "")}${path}`);
        expect(init).toMatchObject({ method, redirect: "error" });
      }
    },
  );
});

describe("searchSupermemory", () => {
  it("posts the query to the namespace, returning search results on success", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          results: [
            {
              id: "mem_fake",
              memory: "User prefers British English",
              similarity: 0.9,
              system: { updatedAt: "2026-11-01T00:00:00.000Z" },
            },
          ],
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await searchSupermemory("spelling preference", "autobots:bot-123", config);

    expect(result).toEqual({
      ok: true,
      results: [
        {
          memory: "User prefers British English",
          similarity: 0.9,
          updatedAt: "2026-11-01T00:00:00.000Z",
          id: "mem_fake",
          containerTag: "autobots:bot-123",
        },
      ],
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://localhost:6767/ns/autobots%3Abot-123/search");
    expect(init.headers.Authorization).toBe("Bearer sm_test_key");
    expect(init.redirect).toBe("error");
    expect(JSON.parse(init.body)).toStrictEqual({
      query: "spelling preference",
      searchMode: "memories",
      threshold: 0.6,
      limit: MAX_RECALLED_MEMORIES,
    });
    vi.unstubAllGlobals();
  });

  it("reports a non-OK response instead of throwing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 500 })));
    const result = await searchSupermemory("anything", "autobots:bot-123", config);
    expect(result).toEqual({ ok: false, error: expect.stringContaining("500") });
    vi.unstubAllGlobals();
  });

  it("reports an unreachable server instead of throwing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED")));
    const result = await searchSupermemory("anything", "autobots:bot-123", config);
    expect(result).toEqual({ ok: false, error: expect.stringContaining("unreachable") });
    vi.unstubAllGlobals();
  });

  it("treats document chunks as memory text when the search result has no memory field", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ results: [{ chunk: "Older decision: use Postgres." }] }), {
          status: 200,
        }),
      ),
    );

    const result = await searchSupermemory("database", "autobots:bot-123", config);

    expect(result).toEqual({
      ok: true,
      results: [
        {
          memory: "Older decision: use Postgres.",
          similarity: 0,
          containerTag: "autobots:bot-123",
        },
      ],
    });
    vi.unstubAllGlobals();
  });

  it("drops malformed search hits instead of injecting empty memories", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ results: [{}, { memory: "  " }, "nope", { memory: "kept" }] }),
          {
            status: 200,
          },
        ),
      ),
    );

    const result = await searchSupermemory("anything", "autobots:bot-123", config);

    expect(result).toEqual({
      ok: true,
      results: [{ memory: "kept", similarity: 0, containerTag: "autobots:bot-123" }],
    });
    vi.unstubAllGlobals();
  });

  it("bounds each recalled memory to the provider content limit", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ results: [{ memory: `kept${"x".repeat(20_000)}` }] })),
        ),
    );

    const result = await searchSupermemory("anything", "autobots:bot-123", config);

    expect(result.ok && result.results[0]?.memory).toHaveLength(MAX_MEMORY_CONTENT_CHARS);
    vi.unstubAllGlobals();
  });

  it("rejects an oversized search response before buffering it", async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        headers: new Headers({
          "content-length": String(MAX_MEMORY_RESPONSE_BYTES + 1),
        }),
        body: { cancel },
      }),
    );

    const result = await searchSupermemory("anything", "autobots:bot-123", config);

    expect(result).toEqual({
      ok: false,
      error: expect.stringContaining("response is too large"),
    });
    expect(cancel).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("caps a chunked search response without a content length", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(new Uint8Array(MAX_MEMORY_RESPONSE_BYTES + 1))),
    );

    const result = await searchSupermemory("anything", "autobots:bot-123", config);

    expect(result).toEqual({ ok: false, error: "Supermemory response is too large." });
    vi.unstubAllGlobals();
  });
});

describe("searchSupermemoryContainers", () => {
  it("deduplicates and ranks results from shared and bot containers", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ results: [{ memory: "shared", similarity: 0.7 }] }), {
            status: 200,
          }),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              results: [
                { memory: "private", similarity: 0.9 },
                { memory: "shared", similarity: 0.6 },
              ],
            }),
            { status: 200 },
          ),
        ),
    );

    await expect(
      searchSupermemoryContainers("query", ["autobots:workspace:ws-1", "autobots:bot-1"], config),
    ).resolves.toEqual({
      ok: true,
      results: [
        { memory: "private", similarity: 0.9, containerTag: "autobots:bot-1" },
        { memory: "shared", similarity: 0.7, containerTag: "autobots:workspace:ws-1" },
      ],
    });
    vi.unstubAllGlobals();
  });

  it("keeps a fact's best score while citing the copy that has an id", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ results: [{ memory: "tea", similarity: 0.9 }] }))
        .mockResolvedValueOnce(
          Response.json({ results: [{ id: "mem_b", memory: "tea", similarity: 0.4 }] }),
        ),
    );

    await expect(
      searchSupermemoryContainers("query", ["autobots:workspace:ws-1", "autobots:bot-1"], config),
    ).resolves.toEqual({
      ok: true,
      results: [{ id: "mem_b", memory: "tea", similarity: 0.9, containerTag: "autobots:bot-1" }],
    });
  });
});

describe("saveSupermemoryMemory", () => {
  it("posts the content and container tag on success", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await saveSupermemoryMemory(
      "User prefers British English",
      "autobots:bot-123",
      config,
    );

    expect(result).toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://localhost:6767/ns/autobots%3Abot-123/document");
    expect(init.redirect).toBe("error");
    expect(JSON.parse(init.body)).toStrictEqual({
      content: "User prefers British English",
      dreaming: "instant",
    });
    vi.unstubAllGlobals();
  });

  it("caps oversized content at the API limit", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await saveSupermemoryMemory(
      `prefix ${"x".repeat(MAX_MEMORY_CONTENT_CHARS)}`,
      "autobots:bot-123",
      config,
    );

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(body.content).toHaveLength(MAX_MEMORY_CONTENT_CHARS);
    vi.unstubAllGlobals();
  });

  it("reports a non-OK response instead of throwing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 401 })));
    const result = await saveSupermemoryMemory("fact", "autobots:bot-123", config);
    expect(result).toEqual({ ok: false, error: expect.stringContaining("401") });
    vi.unstubAllGlobals();
  });
});

describe("saveSupermemoryMemoryToContainers", () => {
  it("writes shared memories to both the workspace and bot containers", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      saveSupermemoryMemoryToContainers(
        "fact",
        ["autobots:workspace:ws-1", "autobots:bot-1"],
        config,
      ),
    ).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });
});

describe("deleteSupermemoryContainer", () => {
  it("deletes the namespace on success", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await deleteSupermemoryContainer("autobots:bot-123", config);

    expect(result).toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://localhost:6767/ns/autobots%3Abot-123");
    expect(init.method).toBe("DELETE");
    expect(init.redirect).toBe("error");
    vi.unstubAllGlobals();
  });

  // DELETE /ns/{namespace} responses from the Supermemory OpenAPI spec.
  it.each([
    [200, { ok: true }],
    [404, { ok: true }],
    [403, { ok: false, error: SUPERMEMORY_DELETE_FORBIDDEN_ERROR }],
    [401, { ok: false, error: "Supermemory container delete failed: 401" }],
    [409, { ok: false, error: "Supermemory container delete failed: 409" }],
    [500, { ok: false, error: "Supermemory container delete failed: 500" }],
  ] satisfies [number, SupermemorySaveResponse][])(
    "maps a %i response",
    async (status, expected) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status })));
      await expect(deleteSupermemoryContainer("autobots:bot-123", config)).resolves.toEqual(
        expected,
      );
    },
  );
});

describe("probeSupermemory", () => {
  it("succeeds when the namespaces endpoint responds", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("[]", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await probeSupermemory(config);
    expect(result).toEqual({ ok: true });
    expect(fetchMock.mock.calls[0]![1].redirect).toBe("error");
    vi.unstubAllGlobals();
  });

  it("fails when the endpoint rejects the key", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 401 })));
    const result = await probeSupermemory(config);
    expect(result).toEqual({ ok: false, error: expect.stringContaining("401") });
    vi.unstubAllGlobals();
  });

  it("fails when nothing is listening", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED")));
    const result = await probeSupermemory(config);
    expect(result).toEqual({ ok: false, error: expect.stringContaining("unreachable") });
    vi.unstubAllGlobals();
  });
});

describe("private-host transport", () => {
  const pinned = [{ address: "172.18.0.4", family: 4 as const }];

  it("rechecks pinned addresses without resolving the name again", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ results: [] }), { status: 200 }));
    const resolveHostname = vi.fn();

    const result = await searchSupermemory("query", "fake:tag", {
      baseUrl: "http://supermemory:6767",
      apiKey: "sm_test_key",
      resolveHostname,
      pinnedAddresses: pinned,
      fetch: fetchMock,
    });

    expect(result).toEqual({ ok: true, results: [] });
    expect(resolveHostname).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("rejects a pinned public address before the request", async () => {
    const fetchMock = vi.fn();
    const resolveHostname = vi.fn();

    const result = await searchSupermemory("query", "fake:tag", {
      baseUrl: "http://supermemory:6767",
      apiKey: "sm_test_key",
      resolveHostname,
      pinnedAddresses: [{ address: "203.0.113.10", family: 4 }],
      fetch: fetchMock,
    });

    expect(result.ok).toBe(false);
    expect(resolveHostname).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // A finished Response from a stub hides this: the dispatcher close waits for
  // the body, and the caller cannot read that body until close returns.
  it("reads a body that arrives after the response headers", async () => {
    const payload = JSON.stringify({
      results: [{ memory: "late", similarity: 1, containerTag: "fake:tag" }],
    });
    const server = createServer((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      response.flushHeaders();
      setTimeout(() => response.end(payload), 50);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      await expect(
        searchSupermemory(
          "query",
          "fake:tag",
          {
            baseUrl: `http://supermemory:${port}`,
            apiKey: "sm_test_key",
            resolveHostname: async () => [{ address: "127.0.0.1", family: 4 }],
          },
          undefined,
          AbortSignal.timeout(2_000),
        ),
      ).resolves.toEqual({
        ok: true,
        results: [{ memory: "late", similarity: 1, containerTag: "fake:tag" }],
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("cancels unread probe, save, and delete bodies", async () => {
    const sockets = new Set<Socket>();
    const server = createServer((request, response) => {
      // A local tool can probe any listening loopback port; only Supermemory calls
      // are answered and count towards the sockets the client must release.
      if (!/^\/(ns\/|namespaces\?)/.test(request.url ?? "")) {
        request.resume();
        response.writeHead(404).end();
        return;
      }
      sockets.add(request.socket);
      request.socket.on("close", () => sockets.delete(request.socket));
      request.resume();
      response.writeHead(request.url?.includes("search") ? 500 : 200, {
        "content-type": "application/json",
      });
      response.flushHeaders();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const connection = {
      baseUrl: `http://supermemory:${port}`,
      apiKey: "sm_test_key",
      resolveHostname: async () => [{ address: "127.0.0.1", family: 4 as const }],
    };
    try {
      await expect(probeSupermemory(connection)).resolves.toEqual({ ok: true });
      await expect(saveSupermemoryMemory("fact", "fake:tag", connection)).resolves.toEqual({
        ok: true,
      });
      await expect(deleteSupermemoryContainer("fake:tag", connection)).resolves.toEqual({
        ok: true,
      });
      await expect(searchSupermemory("query", "fake:tag", connection)).resolves.toEqual({
        ok: false,
        error: expect.stringContaining("500"),
      });
      await vi.waitFor(() => expect(sockets.size).toBe(0), { timeout: 1_000, interval: 20 });
      expect(sockets.size).toBe(0);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("oversized Supermemory answers", () => {
  it("does not call another read failure too large", async () => {
    const body = new ReadableStream({
      pull: (controller) => controller.error(new Error("Supermemory response is too large.")),
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));

    const result = await searchSupermemory("anything", "autobots:bot-123", config);

    expect(result).toMatchObject({ ok: false });
    expect(result).not.toEqual({ ok: false, error: "Supermemory response is too large." });
  });
});

describe("supermemory emoji limits", () => {
  it("does not cut an emoji in half when saving", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const limit = MAX_MEMORY_CONTENT_CHARS - 1;
    await saveSupermemoryMemory(`${"x".repeat(limit)}😀 tail`, "autobots:bot-123", config);
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(body.content).toBe("x".repeat(limit));
    vi.unstubAllGlobals();
  });

  it("does not cut an emoji in half in a recalled memory", async () => {
    const limit = MAX_MEMORY_CONTENT_CHARS - 1;
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ results: [{ memory: `${"x".repeat(limit)}😀 tail` }] })),
        ),
    );
    const result = await searchSupermemory("anything", "autobots:bot-123", config);
    expect(result.ok && result.results[0]?.memory).toBe("x".repeat(limit));
    vi.unstubAllGlobals();
  });
});
