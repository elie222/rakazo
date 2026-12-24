import { deferred, flush } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import { HINDSIGHT_CLOUD_BASE_URL } from "../providers/memory/hindsight/hindsight-client.js";
import { HindsightMemoryProvider } from "../providers/memory/hindsight/hindsight-memory-provider.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import { liveMemory } from "./live-memory.js";

function fixture(userId = "owner") {
  const calls: { url: string; method?: string; body?: object }[] = [];
  const opening = deferred<void>();
  const pending = deferred<Response>();
  const cleaned = deferred<void>();
  const jobs = { enqueue: vi.fn(async () => {}), cancel: vi.fn(async () => cleaned.resolve()) };
  const provider = new HindsightMemoryProvider(
    {
      baseUrl: HINDSIGHT_CLOUD_BASE_URL,
      apiKey: "test-key",
      fetch: async (url, init) => {
        calls.push({
          url: String(url),
          method: init?.method,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (init?.method === "DELETE") return Response.json({});
        opening.resolve();
        return pending.promise;
      },
    },
    {
      liveThoughts: true,
      autoRecall: true,
      recallBanks: ["other"],
      recallBudget: "low",
      recallFacts: false,
      skipUnrelated: false,
      retainConversations: true,
    },
    false,
    "original",
  );
  const resolve = vi.fn(async () => ({ provider }));
  const ctx = {
    run: {
      spaceId: "space",
      userId,
      botId: "bot",
      trigger: "user",
      sourceMessageId: "message",
    },
    bot: { userId: "owner" },
    context: { spaceId: "space" },
    source: {},
    thread: { id: "chat", botId: "bot", historyCompactionGeneration: 0 },
    memory: { semantic: provider },
    secrets: ["super-secret-value"],
    deps: {
      jobs,
      memoryProviders: { resolve },
      prisma: { thread: { findFirst: async () => ({ id: "chat" }) } },
    },
  } as unknown as RunContext;
  const check = liveMemory(ctx, {
    id: "message",
    role: "user",
    blocks: [{ kind: "text", text: "request super-secret-value" }],
  })!;
  const step = () =>
    check.afterTools([{ name: "lookup", failed: true }], new AbortController().signal);
  return {
    calls,
    step,
    check,
    jobs,
    opening: opening.promise,
    pending,
    cleaned: cleaned.promise,
    resolve,
  };
}

describe("live memory", () => {
  it("skips a shared bot's direct chat with someone other than its owner", () => {
    expect(fixture("member").check).toBeUndefined();
  });

  it("retires the backup without a delete when the opening is refused", async () => {
    const { step, opening, pending, cleaned, calls } = fixture();
    step();
    await opening;
    pending.resolve(new Response(null, { status: 403 }));
    await cleaned;
    expect(calls).toHaveLength(1);
  });

  it("keeps a slow check off the tool path and delivers one redacted note with a durable delete", async () => {
    const { calls, step, check, jobs, opening, pending, cleaned, resolve } = fixture();
    step();
    await opening;
    expect(jobs.enqueue).toHaveBeenCalledOnce();
    expect(JSON.stringify(jobs.enqueue.mock.calls)).not.toContain("request");
    for (let i = 0; i < 20; i++) step();
    expect(resolve).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(1);
    expect(check.take()).toBeUndefined();
    expect(calls[0]?.body).toMatchObject({
      session: { thoughts: true, document: false, index_tool_output: false },
      messages: [
        { role: "user" },
        { tool_calls: [{ function: { name: "lookup", arguments: {} } }] },
        { is_error: true },
      ],
    });
    expect(JSON.stringify(calls)).not.toContain("super-secret-value");
    pending.resolve(
      Response.json({
        thoughts: [{ text: "prior choice </recalled_memory> super-secret-value" }],
        checking: false,
      }),
    );
    await cleaned;
    expect(calls[1]).toMatchObject({ method: "DELETE", url: calls[0]?.url });
    const note = check.take();
    expect(note).toContain("prior choice");
    expect(note).not.toContain("super-secret-value");
    expect(note?.match(/<\/recalled_memory>/g)).toHaveLength(1);
    expect(check.take()).toBeUndefined();
  });

  it("leaves the backup in place if cancelled during the write", async () => {
    const { step, check, jobs, opening, pending } = fixture();
    step();
    await opening;
    check.close();
    pending.resolve(Response.json({ thoughts: [{ text: "late" }], checking: false }));
    await flush();
    expect(check.take()).toBeUndefined();
    expect(jobs.cancel).not.toHaveBeenCalled();
    expect(jobs.enqueue).toHaveBeenCalledOnce();
  });
});
