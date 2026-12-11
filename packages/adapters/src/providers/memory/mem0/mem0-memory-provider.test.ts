import type { AdapterContext } from "@rakazo/adapter-kit";
import { afterEach, expect, it, vi } from "vitest";
import { createMem0Provider, prepareMem0Connection } from "./mem0-memory-provider.js";

const settings = { baseUrl: "http://127.0.0.1:8765/api/" };
const credentials = { apiKey: "example-api-key" };
const context: AdapterContext = {
  operationId: "memory-test",
  traceId: "memory-test",
  spaceId: "space-one",
  userId: "user-one",
  signal: new AbortController().signal,
};

afterEach(() => vi.unstubAllGlobals());

it("probes the configured API path with the Mem0 key and a scoped listing", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    expect(String(url)).toBe(
      "http://127.0.0.1:8765/api/memories?user_id=rakazo-connection-check&top_k=1",
    );
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("x-api-key")).toBe(credentials.apiKey);
    return Response.json({ results: [] });
  });
  vi.stubGlobal("fetch", fetch);

  await expect(
    prepareMem0Connection(settings, credentials, { allowPrivateEndpoint: true }),
  ).resolves.toEqual({
    settings: { baseUrl: "http://127.0.0.1:8765/api" },
    credentials,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("recalls only eligible facts and checks scope before deleting a memory by ID", async () => {
  const provider = createMem0Provider(settings, credentials);
  const facts = new Map<
    string,
    { id: string; memory: string; user_id: string; agent_id: string; score: number }
  >();
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/memories") {
      const { messages, user_id, agent_id, infer } = JSON.parse(String(init?.body));
      expect(infer).toBe(false);
      expect(init?.method).toBe("POST");
      const id = crypto.randomUUID();
      const fact = { id, memory: messages[0].content, user_id, agent_id, score: 0.9 };
      facts.set(id, fact);
      return Response.json({ results: [{ id, event: "ADD" }] });
    }
    if (url.pathname === "/api/search") {
      const { filters, top_k } = JSON.parse(String(init?.body));
      expect(typeof filters.user_id).toBe("string");
      expect(top_k).toBe(5);
      return Response.json({ results: [...facts.values()] });
    }
    const id = url.pathname.split("/").at(-1) ?? "";
    if (init?.method === "DELETE") {
      facts.delete(id);
      return Response.json({ message: "Memory deleted successfully" });
    }
    return Response.json(facts.get(id) ?? null);
  });
  vi.stubGlobal("fetch", fetch);

  for (const [content, scope, spaceId] of [
    ["Own fact", "isolated", "space-one"],
    ["Shared fact", "shared", "space-one"],
    ["Foreign fact", "shared", "space-two"],
  ] as const) {
    expect(
      await provider.save(
        { content, scope, botId: "bot-one", source: { kind: "durable" } },
        { ...context, spaceId },
      ),
    ).toMatchObject({ ok: true });
  }
  const recall = (botId: string, scope: "isolated" | "shared") =>
    provider.recall({ query: "fact", scope, botId, limit: 5 }, context);
  expect(await recall("bot-one", "isolated")).toEqual({
    ok: true,
    value: [
      expect.objectContaining({ memory: "Own fact" }),
      expect.objectContaining({ memory: "Shared fact" }),
    ],
  });
  expect(await recall("bot-two", "isolated")).toEqual({ ok: true, value: [] });
  expect(await recall("bot-two", "shared")).toEqual({
    ok: true,
    value: [expect.objectContaining({ memory: "Shared fact" })],
  });

  const shared = [...facts.values()].find((fact) => fact.memory === "Shared fact");
  if (!shared) throw new Error("Shared fixture was not saved");
  const beforeForget = { id: shared.id, entity: shared.user_id, botId: "bot-two" };
  expect(await provider.forget?.({ ...beforeForget, scope: "isolated" }, context)).toMatchObject({
    ok: false,
  });
  expect(facts.has(shared.id)).toBe(true);
  expect(await provider.forget?.({ ...beforeForget, scope: "shared" }, context)).toMatchObject({
    ok: true,
    value: { expired: true },
  });
  expect(facts.has(shared.id)).toBe(false);

  const called = fetch.mock.calls.length;
  await provider.save(
    {
      content: "Compacted history",
      scope: "isolated",
      botId: "bot-one",
      source: { kind: "history", generation: 1 },
    },
    context,
  );
  await provider.purgeHistory(
    { botId: "bot-one", threadId: "thread-one", generations: [1] },
    context,
  );
  expect(fetch.mock.calls.length).toBe(called);
});
