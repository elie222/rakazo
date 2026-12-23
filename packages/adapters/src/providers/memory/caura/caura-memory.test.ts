import { afterEach, expect, it, vi } from "vitest";
import { cauraMemory } from "./caura-memory.js";

const settings = { baseUrl: "http://127.0.0.1:8000" };
const credentials = { apiKey: "test-caura-key" };
const ctx = {
  operationId: "test",
  traceId: "test",
  spaceId: "space",
  userId: "user",
  botId: "a",
  signal: new AbortController().signal,
};
const provider = cauraMemory.create(settings, credentials);
afterEach(() => {
  vi.unstubAllGlobals();
});

it("keeps private facts out of other bots and Spaces even when search returns extra hits", async () => {
  const items: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith("/api/v1/memories")) {
      const row = { ...body, id: String(items.length), score: items.length / 10 };
      items.push(row);
      return Response.json(row);
    }
    expect(url).toBe(settings.baseUrl + "/api/v1/search");
    return Response.json({
      items: [
        ...items,
        { ...items[0], agent_id: body.filter_agent_id, visibility: "scope_team", content: "other" },
      ],
    });
  });
  const save = async (content: string, scope: "shared" | "isolated") =>
    provider.save({ botId: "a", source: { kind: "durable" }, scope, content }, ctx);
  expect((await save("private", "isolated")).ok).toBe(true);
  expect((await save("shared", "shared")).ok).toBe(true);
  const read = async (
    botId: string,
    scope: "shared" | "isolated",
    spaceId = "space",
    limit = 5,
  ) => {
    const result = await provider.recall(
      { query: "facts", scope, botId, limit },
      { ...ctx, spaceId, botId },
    );
    return result.ok ? result.value.map((hit) => hit.memory) : result.error;
  };
  expect(await read("a", "isolated")).toEqual(["private"]);
  expect(await read("a", "shared")).toEqual(["shared", "private"]);
  expect(await read("a", "shared", "space", 1)).toEqual(["shared"]);
  expect(await read("b", "shared")).toEqual(["shared"]);
  expect(await read("b", "isolated")).toEqual([]);
  expect(await read("a", "shared", "elsewhere")).toEqual([]);
});

it("keeps summaries local and does not expose a rejected key or error body", async () => {
  const fetch = vi.fn(async () => new Response(credentials.apiKey, { status: 401 }));
  vi.stubGlobal("fetch", fetch);
  await provider.save(
    { botId: "a", source: { kind: "history", generation: 1 }, scope: "shared", content: "summary" },
    ctx,
  );
  expect(fetch).not.toHaveBeenCalled();
  await expect(
    cauraMemory.prepare(settings, credentials, { allowPrivateEndpoint: true }),
  ).rejects.toThrow(/^Caura request failed: 401$/);
});
