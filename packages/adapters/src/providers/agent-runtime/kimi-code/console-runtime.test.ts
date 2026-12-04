import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { Readable } from "node:stream";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, expect, it, vi } from "vitest";
import { createKimiConsoleDispatcher } from "./provider-console-dispatch.js";
import { createKimiCodeRuntime } from "./runtime.js";

vi.mock("node:https", () => ({ request: vi.fn() }));
afterEach(() => vi.resetAllMocks());

const model = "fixture-wire-model";
const kind = "kimi-code-console-api-key";
const answer = "计划已收到";
const goodBody = [
  { delta: { content: answer }, finish_reason: null },
  { delta: {}, finish_reason: "stop" },
]
  .map((choice) => {
    const frame = {
      id: "synthetic",
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, ...choice }],
    };
    return `data: ${JSON.stringify(frame)}\n\n`;
  })
  .join("")
  .concat("data: [DONE]\n\n");

function mockProvider() {
  const calls: Array<{ url: string; authorization: string; body: unknown }> = [];
  vi.mocked(request).mockImplementation(((
    url: string,
    options: { headers: { authorization: string }; signal: AbortSignal },
    onResponse: (response: IncomingMessage) => void,
  ) =>
    Object.assign(new EventEmitter(), {
      end(body: Buffer) {
        const { authorization } = options.headers;
        calls.push({ url, authorization, body: JSON.parse(body.toString()) });
        queueMicrotask(() => {
          const limited = authorization === "Bearer fixture-key-limited";
          const response = Object.assign(Readable.from([Buffer.from(goodBody)]), {
            statusCode: limited ? 429 : 200,
            headers: { "content-type": "text/event-stream", "transfer-encoding": "chunked" },
            complete: true,
          });
          onResponse(response as unknown as IncomingMessage);
        });
      },
    })) as typeof request);
  return calls;
}

function runFor(name: string): AgentRunRequest {
  return {
    botId: `bot-${name}`,
    threadId: `thread-${name}`,
    runId: name,
    sourceMessageId: `message-${name}`,
    prompt: `Draft the plan for ${name}`,
    instructions: "",
    history: [],
    tools: [],
    model: {
      provider: "fixture",
      id: "same-model",
      apiKey: `fixture-key-${name}`,
      connectionId: `connection-${name}`,
    },
  };
}

function encode(frame: object) {
  return JSON.stringify({ jsonrpc: "2.0", ...frame });
}

function launcher(
  controls: { disconnect?: string; refuse?: string; close?: (runId: string) => Promise<void> } = {},
) {
  const close = vi.fn(async (runId: string) => controls.close?.(runId));
  const runtime = createKimiCodeRuntime({
    admitsInteractiveOwnerTurn: (input) => input.runId !== controls.refuse,
    open({ apiKey, signal, ...binding }) {
      const dispatcher = createKimiConsoleDispatcher(
        {
          ...binding,
          wireModel: model,
          credentialKind: kind,
          region: binding.runId === "peer" ? "overseas" : "china",
        },
        { id: binding.connectionId, kind, apiKey },
        signal,
      );
      if (!dispatcher) throw new Error("Fixture has no dispatcher.");
      const sentPrompt = deferred<string>();
      let receipt: typeof binding | undefined;
      return {
        cwd: "/isolated-fixture",
        async send(frame) {
          if (!("method" in frame) || frame.method !== "session/prompt") return;
          if (!("params" in frame)) throw new Error("Missing fixture prompt params.");
          const { prompt } = frame.params as { prompt: { text: string }[] };
          const content = prompt[0];
          if (!content) throw new Error("Missing fixture prompt text.");
          sentPrompt.resolve(content.text);
        },
        lines: (async function* () {
          yield encode({ id: 1, result: { protocolVersion: 1 } });
          yield encode({ id: 2, result: { sessionId: "fixture-session" } });
          const prompt = await sentPrompt.promise;
          const chunks: Uint8Array[] = [];
          const result = await dispatcher.dispatch(
            {
              ...binding,
              wireModel: model,
              method: "POST",
              endpoint: dispatcher.endpoint,
              messages: [{ role: "user", content: prompt }],
            },
            async (body) => {
              for await (const chunk of body) chunks.push(chunk);
              if (controls.disconnect === binding.runId) throw new Error("Fixture disconnected.");
            },
          );
          if (result.outcome === "completed") receipt = result.receipt;
          // The synthetic child can buffer and emit text even if downstream completion failed.
          if (Buffer.concat(chunks).toString() === goodBody)
            yield encode({
              method: "session/update",
              params: {
                sessionId: "fixture-session",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: answer },
                },
              },
            });
          // A terminal ACP frame alone does not prove successful inference.
          yield encode({ id: 3, result: { stopReason: "end_turn" } });
        })(),
        consumeVerifiedProviderCompletion() {
          const completed = receipt;
          receipt = undefined;
          return completed;
        },
        close: () => close(binding.runId),
      };
    },
  });
  return { runtime, close };
}

it.each([
  ["limited", {}],
  ["disconnect", { disconnect: "disconnect" }],
] as const)("withholds %s without affecting a same-model peer", async (name, controls) => {
  const calls = mockProvider();
  const { runtime, close } = launcher(controls);
  const failed = runtime.run(runFor(name))[Symbol.asyncIterator]();
  const peer = runtime.run(runFor("peer"))[Symbol.asyncIterator]();
  await Promise.all([
    expect(failed.next()).rejects.toThrow(/^Kimi Code ACP turn did not complete\.$/),
    expect(peer.next()).resolves.toEqual({ done: false, value: { type: "text", text: answer } }),
  ]);
  await expect(peer.next()).resolves.toEqual({
    done: false,
    value: { type: "done", text: answer },
  });
  await expect(peer.next()).resolves.toMatchObject({ done: true });
  expect(close.mock.calls.map(([id]) => id).sort()).toEqual([name, "peer"]);
  expect(calls).toHaveLength(2);
  expect(calls).toEqual(
    expect.arrayContaining(
      [name, "peer"].map((id) => ({
        url: `https://api.kimi.${id === "peer" ? "ai" : "com"}/coding/v1/chat/completions`,
        authorization: `Bearer fixture-key-${id}`,
        body: {
          model,
          stream: true,
          messages: [
            {
              role: "user",
              content: JSON.stringify({
                instructions: "",
                history: [],
                prompt: runFor(id).prompt,
              }),
            },
          ],
        },
      })),
    ),
  );
});

it("makes no upstream request for a turn denied at launcher admission", async () => {
  const calls = mockProvider();
  const { runtime, close } = launcher({ refuse: "revoked" });
  await expect(runtime.run(runFor("revoked"))[Symbol.asyncIterator]().next()).rejects.toThrow(
    "eligible personal",
  );
  expect(calls).toEqual([]);
  expect(close).not.toHaveBeenCalled();
});

it("buffers a verified answer until disposal and discards it if cancelled in the meantime", async () => {
  const calls = mockProvider();
  const disposing = deferred<void>();
  const dispose = deferred<void>();
  const { runtime, close } = launcher({
    async close() {
      disposing.resolve();
      await dispose.promise;
    },
  });
  const turn = runtime.run(runFor("cancel"))[Symbol.asyncIterator]();
  const result = vi.fn();
  const first = turn.next().then(result);
  const rejected = expect(first).rejects.toThrow(/^Kimi Code ACP turn did not complete\.$/);
  try {
    await disposing.promise;
    expect(calls).toHaveLength(1);
    expect(result).not.toHaveBeenCalled();
    await runtime.abort("cancel");
  } finally {
    dispose.resolve();
  }
  await rejected;
  expect(close).toHaveBeenCalledExactlyOnceWith("cancel");
});
