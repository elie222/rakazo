import type { AdapterContext } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { HttpMemoryProvider } from "./http-memory-provider.js";

const context = {
  spaceId: "space-1",
  userId: "user-1",
  signal: new AbortController().signal,
} as AdapterContext;

describe("HttpMemoryProvider", () => {
  it("calls recall, save, purge-history, and forget with bearer auth and fixed JSON schema", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/recall")) {
        return Response.json([{ memory: "Likes tea", score: 0.9, id: "m1" }]);
      }
      if (url.endsWith("/save")) {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/purge-history")) {
        return Response.json({ recheck: true });
      }
      return Response.json({ id: "m1", expired: true, reason: null });
    });
    const provider = new HttpMemoryProvider({
      baseUrl: "https://memory.example.com/v1///",
      token: "tok-123",
      fetch: fetchMock as unknown as typeof fetch,
    });

    expect(provider.describe().id).toBe("http");

    const recalled = await provider.recall(
      { query: "tea", scope: "isolated", botId: "bot-1" },
      context,
    );
    expect(recalled).toEqual({
      ok: true,
      value: [{ memory: "Likes tea", score: 0.9, id: "m1" }],
    });

    const saved = await provider.save(
      { scope: "isolated", botId: "bot-1", threadId: "t1", generation: 1, summary: "s" },
      context,
    );
    expect(saved).toEqual({ ok: true, value: undefined });

    const purged = await provider.purgeHistory(
      { scope: "isolated", botId: "bot-1", generations: [1] },
      context,
    );
    expect(purged).toEqual({ ok: true, value: undefined, recheck: true });

    const forgotten = await provider.forget(
      { id: "m1", scope: "isolated", botId: "bot-1" },
      context,
    );
    expect(forgotten).toEqual({ ok: true, value: { id: "m1", expired: true, reason: null } });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://memory.example.com/v1/recall",
      expect.objectContaining({
        method: "POST",
        redirect: "error",
        headers: expect.objectContaining({ authorization: "Bearer tok-123" }),
      }),
    );
  });

  it("marks 401/403 as accountRefused and rejects malformed recall responses", async () => {
    const authFail = new HttpMemoryProvider({
      baseUrl: "https://memory.example.com",
      fetch: vi.fn(async () => new Response("denied", { status: 401 })) as unknown as typeof fetch,
    });
    expect(
      await authFail.recall({ query: "x", scope: "isolated", botId: "bot-1" }, context),
    ).toEqual({
      ok: false,
      error: "HTTP memory /recall failed with 401.",
      accountRefused: true,
    });

    const badJson = new HttpMemoryProvider({
      baseUrl: "https://memory.example.com",
      fetch: vi.fn(async () => Response.json({ wrong: true })) as unknown as typeof fetch,
    });
    expect(
      (await badJson.recall({ query: "x", scope: "isolated", botId: "bot-1" }, context)).ok,
    ).toBe(false);
  });
});
