import { expect, it } from "vitest";
import { AnthropicCache } from "./anthropic-cache.test-support.js";

const cache = () =>
  new AnthropicCache({
    minimum: 1024,
    tokens: (blocks) => blocks.length * 512,
    rates: { input: 4, read: 0.4, write: 5, longWrite: 8 },
  });
const text = { type: "text", text: "Example" };
const mark = { ...text, cache_control: { type: "ephemeral" } };
const hour = { ...text, cache_control: { type: "ephemeral", ttl: "1h" } };
const body = (...content: (typeof mark | typeof text)[]) => ({
  messages: [{ role: "user", content }],
});

it("bills the uncached tail, both write tiers and refreshed reads at request start", () => {
  const run = cache();
  const request = body(text, hour, mark, text);
  expect(run.request(request, 0, "a")).toEqual({
    total: 2048,
    read: 0,
    longWrite: 1024,
    write: 512,
    uncached: 512,
    cost: 0.0128,
  });
  expect(run.request(request, 299999, "a").read).toBe(1536);
  expect(run.request(request, 300000, "a").read).toBe(1536);
  expect(run.request(request, 600000, "a")).toMatchObject({
    read: 1024,
    write: 512,
    longWrite: 0,
    uncached: 512,
  });
  expect(run.request(request, 4200000, "a").read).toBe(0);
});

it("only finds previously written entries in the 20 positions ending at a marker", () => {
  const run = cache();
  expect(run.request(body(mark), 0, "a").uncached).toBe(512);
  run.request(body(text, mark), 1, "a");
  const extended = (extra: number) => body(text, text, ...Array(extra - 1).fill(text), mark);
  expect(run.request(extended(20), 2, "a").read).toBe(0);
  expect(run.request(extended(19), 3, "a").read).toBe(1024);
  expect(run.request(body(text, text), 4, "a").uncached).toBe(1024);
  expect(run.request(body(text, mark), 5, "b").read).toBe(0);
  expect(run.request({ ...body(text, mark), model: "other" }, 6, "a").read).toBe(0);
});
it("retains only the tools when system instructions change", () => {
  const run = cache();
  const request = { tools: [text, mark], system: [mark], ...body(mark) };
  run.request(request, 0, "a");
  expect(run.request({ ...request, system: [{ ...mark, text: "changed" }] }, 1, "a").read).toBe(
    1024,
  );
  expect(
    run.request({ ...request, tools: [{ ...text, text: "changed" }, mark] }, 2, "a").read,
  ).toBe(0);
  expect(() => run.request(body(mark, hour), 3, "a")).toThrow();
  expect(() => run.request(body(mark, mark, mark, mark, mark), 4, "a")).toThrow();
});

it("shares tools and static system prefix across different bots when the system prompt is split", () => {
  const run = cache();
  const botA = {
    tools: [text, mark],
    system: [mark, { ...mark, text: "Bot A" }],
    ...body({ ...mark, text: "Hello from A" }),
  };
  const botB = {
    tools: [text, mark],
    system: [mark, { ...mark, text: "Bot B" }],
    ...body({ ...mark, text: "Hello from B" }),
  };
  run.request(botA, 0, "a");
  // Bot B reads both tools (2 blocks = 1024) and the shared static system block (1 block = 512).
  expect(run.request(botB, 1, "a")).toMatchObject({ read: 1536, write: 1024 });
});
