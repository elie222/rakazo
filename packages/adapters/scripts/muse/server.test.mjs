import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mintToken } from "@rakazo/core/node/opaque-token";
import { startMuseServer } from "./server.mjs";

const version = "2025-11-25";
const names = { ask: "ask_assistant", direct: "assistant_chat" };

function fixture(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "rakazo-muse-server-"));
  const connections = {
    ask: { token: mintToken(), binding: "ask-fixture" },
    direct: { token: mintToken(), binding: "direct-fixture" },
  };
  const servers = [];
  t.after(async () => {
    await Promise.all(servers.map((server) => server.close()));
    rmSync(dataDir, { force: true, recursive: true });
  });
  return {
    connections,
    async start(deliver) {
      const server = await startMuseServer({ port: 0, dataDir, connections, deliver, ...options });
      servers.push(server);
      const url = (mode) => `http://127.0.0.1:${server.port}/rakazo/assistant/${mode}`;
      const post = (mode, body, { headers, signal } = {}) =>
        fetch(url(mode), {
          method: "POST",
          headers: {
            authorization: `Bearer ${connections[mode].token}`,
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-protocol-version": version,
            ...headers,
          },
          body: typeof body === "string" ? body : JSON.stringify(body),
          signal,
        });
      const rpc = async (mode, method, params, options) => {
        const response = await post(mode, { jsonrpc: "2.0", id: 1, method, params }, options);
        assert.equal(response.status, 200);
        return response.json();
      };
      const call = (mode, operationId, text, options) =>
        rpc(mode, "tools/call", toolCall(mode, operationId, text), options);
      return { ...server, url, post, rpc, call };
    },
  };
}

const toolCall = (mode, operationId, text) => ({
  name: names[mode],
  arguments: { text },
  _meta: { "rakazo.dev/operation-id": operationId },
});

test("loopback negotiates JSON MCP, requires a bearer, and isolates the two tool lists", async (t) => {
  const { start, connections } = fixture(t);
  const server = await start(() => assert.fail("Discovery does not deliver a message"));
  const initialize = await server.rpc("ask", "initialize", {
    protocolVersion: version,
    clientInfo: { name: "fixture", version: "1.0.0" },
    capabilities: {},
  });
  assert.equal(initialize.result.protocolVersion, version);
  assert.deepEqual(initialize.result.capabilities, { tools: {} });
  const initialized = await server.post("ask", {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(initialized.status, 202);
  assert.equal(initialized.headers.has("mcp-session-id"), false);
  assert.deepEqual((await server.rpc("ask", "ping")).result, {});

  for (const [mode, name] of Object.entries(names)) {
    const listed = await server.rpc(mode, "tools/list");
    assert.deepEqual(
      listed.result.tools.map((tool) => tool.name),
      [name],
    );
    assert.deepEqual(listed.result.tools[0].inputSchema.required, ["text"]);
    assert.equal(listed.result.tools[0].inputSchema.additionalProperties, false);
  }

  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const unauthorized = await fetch(server.url("ask"), { method: "POST" });
  assert.equal(unauthorized.status, 401);
  const crossMode = await server.post("direct", list, {
    headers: { authorization: `Bearer ${connections.ask.token}` },
  });
  assert.equal(crossMode.status, 401);
  const foreignOrigin = await server.post("ask", list, {
    headers: { origin: "https://example.test" },
  });
  assert.equal(foreignOrigin.status, 403);
  const forgedHost = await new Promise((resolve, reject) => {
    const request = httpRequest(
      server.url("ask"),
      { headers: { host: "example.test" } },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    request.on("error", reject).end();
  });
  assert.equal(forgedHost, 403);
  const stream = await fetch(server.url("ask"), {
    headers: { authorization: `Bearer ${connections.ask.token}` },
  });
  assert.equal(stream.status, 405);
  assert.equal(stream.headers.get("allow"), "POST");
});

test("malformed and cross-mode calls are rejected before the adapter runs", async (t) => {
  const { start } = fixture(t);
  let delivered = 0;
  const server = await start(async () => {
    delivered++;
    throw new Error("Unexpected delivery");
  });
  const parseError = await server.post("ask", "{broken");
  assert.equal(parseError.status, 400);
  assert.equal((await parseError.json()).error.code, -32700);
  const batch = await server.post("ask", [{ jsonrpc: "2.0", id: 1, method: "ping" }]);
  assert.equal(batch.status, 400);
  const oversized = await server.post("ask", " ".repeat(70_000));
  assert.equal(oversized.status, 413);
  const unsupported = await server.post(
    "ask",
    { jsonrpc: "2.0", id: 1, method: "ping" },
    {
      headers: { "mcp-protocol-version": "1980-01-01" },
    },
  );
  assert.equal(unsupported.status, 400);

  const valid = toolCall("ask", "op", "A question");
  for (const params of [
    toolCall("direct", "op", "A question"),
    toolCall("ask", undefined, "A question"),
    toolCall("ask", {}, "A question"),
    toolCall("ask", "op", "   "),
    toolCall("ask", "op", "a\0b"),
    toolCall("ask", "op", String.fromCharCode(0xd800)),
    toolCall("ask", "op", "a".repeat(8_001)),
    { ...valid, arguments: { text: "A question", destination: "other" } },
    { ...valid, _meta: {}, arguments: { text: "A question", operationId: "op" } },
  ]) {
    const invalid = await server.rpc("ask", "tools/call", params);
    assert.equal(invalid.error.code, -32602);
  }
  assert.equal(delivered, 0);
});

test("a completed call replays safely across restart and different bindings stay independent", async (t) => {
  const { start } = fixture(t);
  const seen = [];
  const deliver = async ({ mode, text, operationId, onSent }) => {
    seen.push({ mode, text, operationId });
    await onSent({ pendingMessageId: "fixture-id" });
    return `Reply from ${mode}`;
  };
  const text = "  First line\nSecond line  ";
  const first = await start(deliver);
  const result = await first.call("ask", "same-op", text);
  assert.deepEqual(result.result.content, [{ type: "text", text: "Reply from ask" }]);
  await first.close();

  const second = await start(deliver);
  const replay = await second.call("ask", "same-op", text);
  assert.equal(replay.result.isError, true);
  assert.match(replay.result.content[0].text, /already delivered/i);
  const conflict = await second.call("ask", "same-op", text.trim());
  assert.equal(conflict.result.isError, true);
  assert.match(conflict.result.content[0].text, /different text/i);
  const direct = await second.call("direct", "same-op", text);
  assert.deepEqual(direct.result.content, [{ type: "text", text: "Reply from direct" }]);
  assert.deepEqual(seen, [
    { mode: "ask", text, operationId: "same-op" },
    { mode: "direct", text, operationId: "same-op" },
  ]);
});

test("only one active call per mode reaches the adapter", { timeout: 4_000 }, async (t) => {
  const { start } = fixture(t);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const seen = [];
  const server = await start(async ({ mode, operationId, onSent }) => {
    seen.push(operationId);
    if (mode === "ask") {
      entered.resolve();
      await finish.promise;
    }
    await onSent({ pendingMessageId: "fixture-id" });
    return "Reply";
  });
  const first = server.call("ask", "first", "A question");
  await entered.promise;
  try {
    const calls = await Promise.all([
      server.call("ask", "first", "A question"),
      server.call("ask", "second", "Another question"),
      server.call("direct", "direct", "A direct message"),
    ]);
    assert.deepEqual(
      calls.map((call) => call.result.isError),
      [true, true, undefined],
    );
  } finally {
    finish.resolve();
  }
  assert.equal((await first).result.content[0].text, "Reply");
  assert.equal(
    (await server.call("ask", "second", "Another question")).result.content[0].text,
    "Reply",
  );
  assert.deepEqual(seen, ["first", "direct", "second"]);
});

test("a disconnect or helper close aborts delivery and blocks a retry after restart", {
  timeout: 4_000,
}, async (t) => {
  for (const action of ["disconnect", "close"]) {
    const { start } = fixture(t);
    const dispatched = Promise.withResolvers();
    const aborted = Promise.withResolvers();
    const server = await start(async ({ signal, onSent }) => {
      await onSent({ pendingMessageId: "fixture-id" });
      signal.addEventListener("abort", () => aborted.resolve(signal.reason), { once: true });
      dispatched.resolve();
      throw await aborted.promise;
    });
    const client = new AbortController();
    const request = assert.rejects(
      server.call("ask", "operation", "A question", { signal: client.signal }),
    );
    await dispatched.promise;
    if (action === "disconnect") client.abort();
    else await server.close();
    await request;
    await aborted.promise;
    await server.close();

    let retried = false;
    const restarted = await start(() => {
      retried = true;
    });
    const duplicate = await restarted.call("ask", "operation", "A question");
    assert.equal(duplicate.result.isError, true);
    assert.equal(duplicate.result._meta["rakazo.dev/delivery"], "dispatched");
    assert.equal(retried, false);
  }
});

test("the timeout answers even if delivery ignores the signal, and keeps the mode busy", {
  timeout: 4_000,
}, async (t) => {
  const { start } = fixture(t, { timeoutMs: 100 });
  const settle = Promise.withResolvers();
  let deliverySignal;
  let attempted = 0;
  const server = await start(async ({ signal }) => {
    attempted++;
    deliverySignal = signal;
    return settle.promise;
  });
  try {
    const timedOut = await server.call("ask", "first", "A question");
    assert.equal(deliverySignal.aborted, true);
    assert.equal(timedOut.result.isError, true);
    assert.match(timedOut.result.content[0].text, /timed out/i);
    const busy = await server.call("ask", "second", "A question");
    assert.equal(busy.result.isError, true);
    assert.match(busy.result.content[0].text, /busy/i);
    assert.equal(attempted, 1);
  } finally {
    settle.resolve("Late reply");
  }
  const retry = await server.call("ask", "first", "A question");
  assert.equal(retry.result.isError, true);
  assert.match(retry.result.content[0].text, /could not be verified/i);
});

test("an interrupted preview can be approved again after restart", async (t) => {
  const entered = Promise.withResolvers();
  let approvals = 0;
  const { start } = fixture(t, {
    async approve({ signal }) {
      if (++approvals !== 1) return;
      entered.resolve();
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    },
  });
  let sends = 0;
  const deliver = async ({ onSent }) => {
    sends++;
    await onSent({ pendingMessageId: "fixture-id" });
    return "Reply";
  };
  const first = await start(deliver);
  const interrupted = assert.rejects(first.call("direct", "op", "A question"));
  await entered.promise;
  await first.close();
  await interrupted;

  const restarted = await start(deliver);
  const approval = await restarted.call("direct", "op", "A question");
  assert.equal(approval.result.resultType, "input_required");
  const continuation = {
    ...toolCall("direct", "op", "A question"),
    requestState: approval.result.requestState,
  };
  assert.equal(sends, 0);
  const reply = await restarted.rpc("direct", "tools/call", continuation);
  assert.equal(reply.result.content[0].text, "Reply");
  const replay = await restarted.rpc("direct", "tools/call", continuation);
  assert.equal(replay.result.isError, true);
  assert.equal(sends, 1);
});

test("an expired continuation cannot send and the same operation can ask for fresh approval", async (t) => {
  const { start } = fixture(t, { approve: async () => {} });
  let sends = 0;
  const server = await start(async ({ onSent }) => {
    sends++;
    await onSent({ pendingMessageId: "fixture-id" });
    return "Reply";
  });
  const call = toolCall("direct", "op", "A question");
  const first = await server.call("direct", "op", "A question");
  assert.equal(first.result.resultType, "input_required");
  const stale = { ...call, requestState: first.result.requestState };
  await setTimeout(5_050);
  const expired = await server.rpc("direct", "tools/call", stale);
  assert.equal(expired.result._meta["rakazo.dev/delivery"], "not-sent");
  const second = await server.call("direct", "op", "A question");
  assert.equal(second.result.resultType, "input_required");
  assert.notEqual(second.result.requestState, stale.requestState);
  assert.equal((await server.rpc("direct", "tools/call", stale)).result.isError, true);
  assert.equal(sends, 0);
  const continuation = { ...call, requestState: second.result.requestState };
  assert.equal(
    (await server.rpc("direct", "tools/call", continuation)).result.content[0].text,
    "Reply",
  );
  assert.equal(sends, 1);
});

test("a decline is durable and skips both the preview and dispatch on replay", async (t) => {
  let approvals = 0;
  const { start } = fixture(t, {
    async approve() {
      approvals++;
      throw Object.assign(new Error("private error"), { code: "MUSE_DELIVERY_DENIED" });
    },
  });
  const deliver = () => assert.fail("A declined message must not send");
  const first = await start(deliver);
  const declined = await first.call("ask", "decline", "A question");
  assert.equal(declined.result.isError, true);
  assert.equal(declined.result._meta["rakazo.dev/delivery"], "denied");
  assert.match(declined.result.content[0].text, /declined/i);
  assert.doesNotMatch(JSON.stringify(declined), /private error/);
  await first.close();
  const restarted = await start(deliver);
  assert.deepEqual(await restarted.call("ask", "decline", "A question"), declined);
  assert.equal(approvals, 1);
});

test("an ambiguous adapter failure blocks replays without leaking error details", async (t) => {
  const { start, connections } = fixture(t);
  let sends = 0;
  const server = await start(async () => {
    sends++;
    throw new Error(`private error with ${connections.ask.token}`);
  });
  for (let retry = 0; retry < 2; retry++) {
    const failed = await server.call("ask", "failure", "A question");
    assert.equal(failed.result.isError, true);
    assert.match(failed.result.content[0].text, /could not be verified/i);
    assert.doesNotMatch(JSON.stringify(failed), /private error/);
    assert.equal(JSON.stringify(failed).includes(connections.ask.token), false);
  }
  assert.equal(sends, 1);
});

test("the Rakazo adapters' installed MCP SDK can discover and call both tools", async (t) => {
  const { start, connections } = fixture(t);
  const server = await start(async ({ mode, onSent }) => {
    await onSent({ pendingMessageId: "fixture-id" });
    return `Verified ${mode} reply`;
  });

  for (const [mode, name] of Object.entries(names)) {
    const client = new Client({ name: "rakazo-fixture", version: "1.0.0" });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(server.url(mode)), {
        requestInit: { headers: { authorization: `Bearer ${connections[mode].token}` } },
      });
      await client.connect(transport);
      assert.equal(transport.protocolVersion, version);
      const listed = await client.listTools();
      assert.deepEqual(
        listed.tools.map((tool) => tool.name),
        [name],
      );
      const reply = await client.callTool(toolCall(mode, "sdk-op", "A question"));
      assert.deepEqual(reply.content, [{ type: "text", text: `Verified ${mode} reply` }]);
    } finally {
      await client.close();
    }
  }
});
