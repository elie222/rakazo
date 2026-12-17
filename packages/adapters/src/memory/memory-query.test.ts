import { afterEach, expect, it, vi } from "vitest";
import { searchMemoryNotes, selectMemoryLines } from "./memory-query.js";

afterEach(() => vi.unstubAllEnvs());

it("recalls a saved heading even when newer notes push it out of the inline window", async () => {
  vi.stubEnv("RAKAZO_EMBEDDING_MODEL", "");
  const home = "# Home: Berlin (saved 2026-08-01)";
  const content = [home, "Office: Lisbon (saved 2026-08-02)"].join("\n");
  expect(selectMemoryLines(content, "office", 40)).not.toContain(home);
  const results = await searchMemoryNotes(
    [{ scope: "bot", path: "MEMORY.md", revision: 1, content }],
    "Berlin",
    (text) => text,
    { spaceId: "space", userId: "user", signal: new AbortController().signal },
  );
  expect(results).toMatchObject([{ memory: home }]);
});

it("combines meaning and exact matches using only current, redacted notes and reuses unchanged vectors", async () => {
  vi.stubEnv("RAKAZO_EMBEDDING_MODEL", "vector");
  vi.stubEnv("RAKAZO_EMBEDDING_BASE_URL", "http://localhost:11434/v1");
  vi.stubEnv("RAKAZO_EMBEDDING_API_KEY", "");
  vi.stubEnv("RAKAZO_LOCAL_MODELS_API_KEY", "unused-chat-key");
  const batches: string[][] = [];
  const send: typeof fetch = async (_url, init) => {
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    const input: string[] = JSON.parse(String(init?.body)).input;
    batches.push(input);
    const data = input.map((text, index) => ({
      index,
      embedding: text === "code A7" ? [0, 1] : [2, 0],
    }));
    return Response.json({ data: data.reverse() });
  };
  const search = (content: string, userId = "one") =>
    searchMemoryNotes(
      [{ scope: "bot", path: "MEMORY.md", revision: 1, content }],
      "A7",
      (s) => s.replaceAll("secret", "hidden"),
      { spaceId: "space", userId, botId: "bot", signal: new AbortController().signal },
      send,
    );
  const [first] = await Promise.all([
    search("code A7\nsecret (saved 2026-01-01)"),
    search("code A7\nsecret (saved 2026-01-01)"),
  ]);
  expect(first.map((r) => r.memory)).toEqual(["code A7", "hidden (saved 2026-01-01)"]);
  expect((await search("code A7\nreplacement")).map((r) => r.memory)).toEqual([
    "code A7",
    "replacement",
  ]);
  await search("code A7", "two");
  expect(batches.filter((batch) => batch[0] !== "A7")).toEqual([
    ["code A7", "hidden"],
    ["replacement"],
    ["code A7"],
  ]);
  expect(batches.filter((batch) => batch[0] === "A7")).toHaveLength(4);
});

it("falls back to keyword results on missing vectors and propagates cancellation", async () => {
  vi.stubEnv("RAKAZO_EMBEDDING_MODEL", "unavailable");
  vi.stubEnv("RAKAZO_EMBEDDING_BASE_URL", "https://gateway.example/v1");
  const lookup = (signal: AbortSignal) =>
    searchMemoryNotes(
      [{ scope: "bot", path: "MEMORY.md", revision: 1, content: "map 93\nother note" }],
      "93",
      (s) => s,
      { spaceId: "space", userId: "one", signal },
      async () => Response.json({ data: [] }),
    );
  expect(await lookup(new AbortController().signal)).toMatchObject([{ memory: "map 93" }]);
  await expect(lookup(AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
});

it("requires an explicit endpoint and keeps the embedding credentials separate from chat", async () => {
  vi.stubEnv("RAKAZO_EMBEDDING_MODEL", "custom-model");
  vi.stubEnv("RAKAZO_EMBEDDING_API_KEY", "embedding-key");
  vi.stubEnv("RAKAZO_EMBEDDING_BASE_URL", "");
  vi.stubEnv("RAKAZO_LOCAL_MODELS_URL", "https://chat.example/v1");
  const requests: unknown[] = [];
  const lookup = () =>
    searchMemoryNotes(
      [{ scope: "bot", path: "MEMORY.md", revision: 1, content: "subway" }],
      "metro",
      (v) => v,
      { spaceId: "demo", userId: "user", signal: new AbortController().signal },
      async (url, init) => {
        requests.push([
          String(url),
          new Headers(init?.headers).get("authorization"),
          JSON.parse(String(init?.body)).model,
          init?.redirect,
        ]);
        return Response.json({ data: [{ index: 0, embedding: [1, 0] }] });
      },
    );
  expect(await lookup()).toEqual([]);
  expect(requests).toHaveLength(0);
  vi.stubEnv("RAKAZO_EMBEDDING_BASE_URL", "http://gateway.example/tenant/v1/");
  expect(await lookup()).toEqual([]);
  vi.stubEnv("RAKAZO_EMBEDDING_BASE_URL", "https://gateway.example/tenant/v1/");
  vi.stubEnv("RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC", "0");
  expect(await lookup()).toEqual([]);
  expect(requests).toHaveLength(0);
  vi.stubEnv("RAKAZO_OPENAI_COMPAT_ALLOW_PUBLIC", "1");
  expect(await lookup()).toMatchObject([{ memory: "subway" }]);
  expect(requests).toHaveLength(2);
  for (const request of requests)
    expect(request).toEqual([
      "https://gateway.example/tenant/v1/embeddings",
      "Bearer embedding-key",
      "custom-model",
      "error",
    ]);
});
