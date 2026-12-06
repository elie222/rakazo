import { once } from "node:events";
import { createServer, request as localRequest } from "node:http";
import { request } from "node:https";
import { afterEach, expect, it, vi } from "vitest";
import { createKimiConsoleDispatcher } from "./provider-console-dispatch.js";

vi.mock("node:https", () => ({ request: vi.fn() }));

const model = "fixture-model";
const frames = [
  {
    id: "reply",
    object: "chat.completion.chunk",
    model,
    choices: [{ index: 0, delta: { content: "收到" }, finish_reason: null }],
  },
  {
    id: "reply",
    object: "chat.completion.chunk",
    model,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  },
];
const sse = `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`;
const plan = {
  runId: "run-a",
  connectionId: "connection-a",
  modelId: "saved-model",
  wireModel: model,
  credentialKind: "kimi-code-console-api-key",
  region: "china",
};
const key = { id: plan.connectionId, kind: plan.credentialKind, apiKey: "fixture-key-a" };
const requestFor = (target: typeof plan, endpoint: string) => ({
  runId: target.runId,
  connectionId: target.connectionId,
  modelId: target.modelId,
  wireModel: target.wireModel,
  method: "POST",
  endpoint,
  messages: [{ role: "user" as const, content: "Synthetic task" }],
});
const signal = () => AbortSignal.timeout(5_000);

afterEach(() => vi.resetAllMocks());

async function withLoopback(
  test: (seen: Array<{ auth?: string; method?: string; body: string }>) => Promise<void>,
) {
  const seen: Array<{ auth?: string; method?: string; body: string }> = [];
  const server = createServer(async (req, res) => {
    const data: Uint8Array[] = [];
    for await (const part of req) data.push(part);
    seen.push({
      auth: req.headers.authorization,
      method: req.method,
      body: Buffer.concat(data).toString(),
    });
    const status =
      req.headers.authorization === "Bearer fixture-rate"
        ? 429
        : req.headers.authorization === "Bearer fixture-redirect"
          ? 307
          : 200;
    res.writeHead(status, {
      "content-type": "text/event-stream",
      ...(status === 307 ? { location: "https://api.kimi.ai/coding/v1/chat/completions" } : {}),
    });
    res.write(sse);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback fixture address");
  vi.mocked(request).mockImplementation(((
    _: string,
    options: object,
    callback: Parameters<typeof localRequest>[2],
  ) => localRequest(`http://127.0.0.1:${address.port}`, options, callback)) as typeof request);
  try {
    await test(seen);
  } finally {
    server.closeAllConnections();
    const closed = once(server, "close");
    server.close();
    await closed;
  }
}

async function consume(body: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for await (const part of body) chunks.push(part);
  expect(Buffer.concat(chunks).toString()).toBe(sse);
}

it.each([
  ["fixture-rate", "rate_limited"],
  ["fixture-redirect", "upstream_failed"],
] as const)(
  "keeps a failed %s attempt separate from a same-model sibling",
  async (failedKey, outcome) => {
    await withLoopback(async (seen) => {
      const other = { ...plan, runId: "run-b", connectionId: "connection-b", region: "overseas" };
      const a = createKimiConsoleDispatcher(plan, { ...key, apiKey: failedKey }, signal())!;
      const b = createKimiConsoleDispatcher(
        other,
        { ...key, id: other.connectionId, apiKey: "fixture-key-b" },
        signal(),
      )!;
      const noForward = vi.fn(async () => {
        throw new Error("must not forward rejected responses");
      });
      const [fail, success] = await Promise.all([
        a.dispatch(requestFor(plan, a.endpoint), noForward),
        b.dispatch(requestFor(other, b.endpoint), consume),
      ]);
      expect(fail).toEqual({ outcome });
      expect(noForward).not.toHaveBeenCalled();
      expect(success).toEqual({
        outcome: "completed",
        receipt: { runId: other.runId, connectionId: other.connectionId, modelId: other.modelId },
      });
      await expect(a.dispatch(requestFor(plan, a.endpoint), noForward)).resolves.toEqual({
        outcome: "rejected",
      });
      expect(request).toHaveBeenCalledTimes(2);
      expect(vi.mocked(request).mock.calls.map(([url]) => url)).toEqual([
        "https://api.kimi.com/coding/v1/chat/completions",
        "https://api.kimi.ai/coding/v1/chat/completions",
      ]);
      expect(seen).toHaveLength(2);
      expect(seen.map((call) => call.auth).sort()).toEqual(
        [`Bearer ${failedKey}`, "Bearer fixture-key-b"].sort(),
      );
      for (const call of seen) {
        expect(call.method).toBe("POST");
        expect(JSON.parse(call.body)).toEqual({
          model,
          stream: true,
          messages: [{ role: "user", content: "Synthetic task" }],
        });
      }
    });
  },
);

it("rejects a different saved connection and the wrong regional route before opening HTTPS", async () => {
  expect(createKimiConsoleDispatcher(plan, { ...key, id: "different" }, signal())).toBeUndefined();
  const caller = createKimiConsoleDispatcher(plan, key, signal())!;
  await expect(
    caller.dispatch(requestFor(plan, "https://api.kimi.ai/coding/v1/chat/completions"), consume),
  ).resolves.toEqual({ outcome: "rejected" });
  expect(request).not.toHaveBeenCalled();
});

it("does not certify a completed provider body if downstream delivery fails", async () => {
  await withLoopback(async () => {
    const caller = createKimiConsoleDispatcher(plan, key, signal())!;
    await expect(
      caller.dispatch(requestFor(plan, caller.endpoint), async (relay) => {
        await consume(relay);
        throw new Error("synthetic client disconnected");
      }),
    ).resolves.toEqual({ outcome: "upstream_failed" });
    expect(request).toHaveBeenCalledOnce();
  });
});

it("rejects non-text messages and an oversized text request without dispatch", async () => {
  for (const messages of [
    [{ role: "user" as const, content: "x".repeat(256 * 1024 + 1) }],
    [{ role: "tool", content: "synthetic tool result" }],
  ]) {
    const caller = createKimiConsoleDispatcher(plan, key, signal())!;
    const attempted = { ...requestFor(plan, caller.endpoint), messages };
    await expect(
      caller.dispatch(attempted as Parameters<typeof caller.dispatch>[0], consume),
    ).resolves.toEqual({ outcome: "rejected" });
  }
  expect(request).not.toHaveBeenCalled();
});
