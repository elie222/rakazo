import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { expect, it } from "vitest";
import type { ResponsesBody } from "./openai-cache.test-support.js";
import { astraCache, legacyCache } from "./openai-cache.test-support.js";
import { PiAgentRuntime } from "./pi-runtime.js";

async function request(prompt: string, history: AgentRunRequest["history"] = []) {
  let body: ResponsesBody | undefined;
  const runtime = new PiAgentRuntime({
    modelFetch: async (_url, init) => {
      body = JSON.parse(String(init?.body));
      const completed = {
        type: "response.completed",
        response: {
          id: "resp_fixture",
          status: "completed",
          output: [],
          usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
        },
      };
      return new Response(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  for await (const _event of runtime.run(
    {
      botId: "bot",
      threadId: "thread",
      runId: "run",
      prompt,
      instructions: "Answer briefly.",
      allowSilentEmpty: true,
      history,
      tools: [],
      model: { provider: "openai", id: "gpt-6.3-astra", apiKey: "fixture-key", billing: "api_key" },
    },
    {
      operationId: "wire-test",
      traceId: "trace",
      spaceId: "space",
      userId: "user",
      signal: new AbortController().signal,
    },
  )) {
    // Drain the response.
  }
  if (!body) throw new Error("Missing provider request");
  return body;
}

// Fixed synthetic visible units and per-million input rates make the bill deterministic.
const prices = { input: 4, read: 0.2 };
const minute = 60_000;
const user = { role: "user", content: "Check." };

it("bills a serialized Astra follow-up for the appended reply and question only", async () => {
  const first = await request("Check.");
  const follow = await request("Next.", [
    { role: "user", id: "first", content: "Check." },
    { role: "assistant", id: "reply", content: "Done." },
  ]);
  expect(first.prompt_cache_key).toBe("thread:bot");
  const cache = astraCache(() => 512, prices);
  expect(cache(first, 0)).toEqual({
    total: 1024,
    write: 1024,
    read: 0,
    uncached: 0,
    cost: 0.00512,
  });
  expect(cache(follow, 6 * minute)).toEqual({
    total: 2048,
    write: 1024,
    read: 1024,
    uncached: 0,
    cost: 0.0053248,
  });
  expect(cache({ ...follow, prompt_cache_key: "different" }, 7 * minute).read).toBe(0);
  expect(cache({ ...follow, tools: [{ type: "web_search" }] }, 7 * minute).read).toBe(0);
  expect(cache(follow, 7 * minute, "other-worker").read).toBe(0);
  expect(cache({ ...follow, instructions: "Changed" }, 8 * minute)).toMatchObject({
    read: 2048,
    uncached: 512,
    write: 0,
  });
});

it("checks only eligible endpoints and the initial developer block beyond the lookback", () => {
  const cache = astraCache(() => 1024, prices);
  const dev = { role: "developer", content: "Policy" };
  const ask = (count: number) => ({
    model: "gpt-6.3-astra",
    input: [dev, ...Array(count).fill(user)],
  });
  cache(ask(0), 0);
  cache(ask(1), 1);
  expect(cache(ask(21), 2).read).toBe(2048);
  expect(cache(ask(42), 3).read).toBe(1024);
  const tool = { type: "function_call_output", content: "ok" };
  const start = { ...ask(0), input: [tool] };
  cache(start, 4);
  expect(
    cache({ ...start, input: [tool, tool, { role: "assistant", content: "Done." }] }, 5),
  ).toMatchObject({ read: 0, write: 2048, uncached: 1024 });
});

it("handles minimums, read refresh, expiry, disabled caching and upgrades", () => {
  const cache = astraCache(() => 512, prices);
  const body = { model: "gpt-6.3-astra", input: [user, user] };
  expect(cache({ ...body, input: [user] }, 0).uncached).toBe(512);
  expect(cache({ ...body, prompt_cache_options: { mode: "explicit" } }, 0).uncached).toBe(1024);
  expect(cache(body, 0).write).toBe(1024);
  expect(cache(body, 29 * minute).read).toBe(1024);
  expect(cache(body, 58 * minute).read).toBe(1024);
  expect(cache(body, 88 * minute).read).toBe(0);
  expect(cache({ ...body, prompt_cache_options: { ttl: "12h" } }, 89 * minute)).toMatchObject({
    write: 1024,
    read: 0,
    cost: 0.01024,
  });
  expect(cache(body, 790 * minute).read).toBe(1024);
  expect(cache(body, 820 * minute).read).toBe(0);
});

it("rounds legacy reads and keeps short and extended retention scenarios distinct", () => {
  const profile = { interval: 128, hidden: 0, minimum: 1024, idleMs: 10 * minute };
  const cache = legacyCache(
    (b) => Array.from(String(b.input[0]?.content), (c) => c.charCodeAt(0)),
    prices,
    profile,
  );
  const body = (n: number) => ({
    model: "gpt-4.1",
    input: [{ role: "user", content: "a".repeat(n) }],
  });
  expect(cache(body(1023), 0).read).toBe(0);
  expect(cache(body(1153), 1).read).toBe(0);
  expect(cache(body(1200), 2)).toEqual({
    total: 1200,
    read: 1152,
    write: 0,
    uncached: 48,
    cost: expect.closeTo(0.0004224, 10),
  });
  expect(cache(body(1200), 11 * minute).read).toBe(0);
  const long = { ...body(1200), prompt_cache_key: "other", prompt_cache_retention: "24h" as const };
  cache(long, 11 * minute);
  expect(cache(long, 60 * minute).read).toBe(1152);
});
