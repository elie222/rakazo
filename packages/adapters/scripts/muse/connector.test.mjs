import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mintToken } from "@rakazo/core/node/opaque-token";
import { ConnectorRegistry } from "../../src/integrations/connector-registry.ts";
import {
  AssistantDeliveryError,
  AssistantNotSentError,
  executeAssistantChat,
} from "../../src/mcp/assistant-chat.ts";
import { McpConnector } from "../../src/mcp/mcp-connector.ts";
import { Beeper } from "../../src/providers/integration/beeper/beeper.mjs";
import { EncryptedSecretStore } from "../../src/secrets/secrets.ts";
import { runMuseCli } from "./cli.mjs";
import { startMuseServer } from "./server.mjs";

function fixture(t, deliver, approve = async () => {}) {
  return connectorFixture(t, (options) => startMuseServer({ ...options, deliver, approve }));
}

async function connectorFixture(t, startHelper) {
  const dataDir = mkdtempSync(join(tmpdir(), "assistant-test-"));
  let helper;
  let mcp;
  t.after(async () => {
    await mcp?.close();
    await helper?.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const context = {
    userId: "owner",
    spaceId: "personal",
    botId: "bot",
    operationId: "test",
    traceId: "test",
    signal: AbortSignal.timeout(10_000),
  };
  const connections = {
    ask: { token: mintToken(), binding: "first" },
    direct: { token: mintToken(), binding: "second" },
  };
  helper = await startHelper({ port: 0, connections, dataDir });
  const secrets = new EncryptedSecretStore(randomBytes(32).toString("hex"));
  const rows = [];
  const records = new Map();
  for (const [mode, { token }] of Object.entries(connections)) {
    const record = await secrets.put(JSON.stringify({ secret: token }), context);
    records.set(record.id, record);
    rows.push({
      serverId: mode,
      botId: context.botId,
      allowAllTools: true,
      server: {
        id: mode,
        name: mode,
        slug: mode,
        transport: "streamable_http",
        endpoint: `http://127.0.0.1:${helper.port}/rakazo/assistant/${mode}`,
        revision: 1,
        secretId: record.id,
      },
    });
  }
  const prisma = {
    spacePolicy: { findUnique: async () => null },
    botMcpServer: {
      findMany: async () => rows,
      findFirst: async ({ where }) => rows.find((row) => row.serverId === where.serverId),
    },
    mcpServer: { findMany: async () => [], findFirst: async () => null },
    secret: { findFirst: async ({ where }) => records.get(where.id) },
  };
  mcp = new McpConnector(prisma, secrets, { allowPrivateEndpoint: true });
  const connector = new ConnectorRegistry([mcp]);
  const direct = (overrides) =>
    executeAssistantChat({
      prisma,
      connector,
      ...context,
      serverId: "direct",
      revision: 1,
      sourceMessageId: "original",
      runId: "initial",
      text: "direct text",
      ...overrides,
    });
  return { connector, context, direct, rows, helper };
}

test("a closed helper fails before dispatch so the original message can be retried", async (t) => {
  const { helper, direct } = await fixture(t, () => assert.fail("Unexpected delivery"));
  await helper.close();
  await assert.rejects(direct(), AssistantNotSentError);
});

test("a Beeper outage before POST permits a fresh approval for the same message", async (t) => {
  const requests = [];
  const offline = new Beeper("test", async (_url, options) => {
    requests.push(options.method);
    throw new Error("offline");
  });
  let approvals = 0;
  const { direct } = await fixture(
    t,
    async ({ text, signal, onSent }) => {
      if (approvals === 1)
        return offline.ask({
          accountId: "personal",
          chatId: "private",
          text,
          signal,
          onSent,
          acceptReply: async () => true,
        });
      await onSent({ pendingMessageId: "retry" });
      return "recovered";
    },
    async () => {
      approvals++;
    },
  );
  await assert.rejects(direct(), AssistantNotSentError);
  assert.deepEqual(requests, ["GET"]);
  assert.equal(await direct({ runId: "retry" }), "recovered");
  assert.equal(approvals, 2);
});

test("a terminal decline reaches Rakazo as a denied delivery", async (t) => {
  let approvals = 0;
  const { direct } = await fixture(
    t,
    () => assert.fail("A declined message must not send"),
    async () => {
      approvals++;
      throw Object.assign(new Error("Declined in the terminal"), { code: "MUSE_DELIVERY_DENIED" });
    },
  );
  const declined = (error) =>
    error instanceof AssistantDeliveryError && error.delivery === "denied";
  await assert.rejects(direct(), declined);
  await assert.rejects(direct({ runId: "another attempt" }), declined);
  assert.equal(approvals, 1);
});

test("Rakazo discovers only Ask and sends each approved Muse turn once to its paired Beeper chat", async (t) => {
  const transcript = [];
  const events = [];
  const accountID = "test-account";
  const beeperToken = "synthetic-beeper-token";
  const replies = { first: "Ask side answer", second: "Direct side answer" };
  const chats = Object.keys(replies).map((id) => ({
    id,
    title: id,
    accountID,
    type: "single",
    participants: {
      items: [{ id: "self", isSelf: true }, { id: "peer" }],
      total: 2,
      hasMore: false,
    },
  }));
  const directChat = chats.find(({ id }) => id === "second");
  const messages = new Map();
  const page = (items) => Response.json({ items, hasMore: false });
  const fetchBeeper = async (input, { method, headers, body }) => {
    const url = new URL(input);
    assert.equal(url.origin, "http://127.0.0.1:23373");
    assert.equal(new Headers(headers).get("Authorization"), `Bearer ${beeperToken}`);
    if (url.pathname === "/v1/accounts") {
      return Response.json([
        { accountID, network: "Muse", status: "connected", user: { id: "self" } },
      ]);
    }
    if (url.pathname === "/v1/chats/search") return page(chats);
    const match = /^\/v1\/chats\/([^/]+)(?:\/messages(?:\/([^/]+))?)?$/.exec(url.pathname);
    assert.ok(match, `Unexpected Beeper endpoint: ${url.pathname}`);
    const [, chatID, messageID] = match;
    const chat = chats.find(({ id }) => id === chatID);
    assert.ok(chat, `Unexpected Beeper chat: ${chatID}`);
    if (url.pathname === `/v1/chats/${chatID}`) return Response.json(chat);
    if (method === "POST") {
      events.push({ chatID, body: JSON.parse(body) });
      const row = { accountID, chatID, timestamp: "2027-01-01T00:00:00Z" };
      messages.set(chatID, {
        pending: { ...row, id: "sent", senderID: "self", sendStatus: { status: "SUCCESS" } },
        reply: {
          ...row,
          id: "reply",
          senderID: "peer",
          linkedMessageID: "sent",
          text: replies[chatID],
        },
      });
      return Response.json({ chatID, pendingMessageID: "pending" });
    }
    const turn = messages.get(chatID);
    if (messageID) return Response.json(turn[messageID]);
    return page(turn ? [turn.reply] : []);
  };

  const startCli = async ({ port, connections, dataDir }) => {
    const stop = new AbortController();
    const ready = Promise.withResolvers();
    const config = {
      version: 1,
      beeperToken,
      connections: Object.fromEntries(
        Object.entries(connections).map(([mode, { token, binding }]) => [
          mode,
          { token, accountId: accountID, chatId: binding },
        ]),
      ),
    };
    const running = runMuseCli(["run"], {
      storage: { dataDir, read: async () => config, exclusive: (action) => action() },
      terminal: {
        write: (line) => transcript.push(line),
        async ask(question) {
          const action = /\b(send|accept)\b/i.exec(question)?.[1].toLowerCase();
          const preview = transcript.slice(-2);
          events.push({ action, preview });
          if (action === "send" && preview[0].includes("Personal")) directChat.title = "Work";
          return "yes";
        },
      },
      signal: stop.signal,
      makeBeeper: (token) => new Beeper(token, fetchBeeper),
      async startServer(options) {
        const helper = await startMuseServer({ ...options, port });
        ready.resolve(helper.port);
        return helper;
      },
    });
    const listeningPort = await Promise.race([
      ready.promise,
      running.then(() => assert.fail("Muse CLI stopped before listening")),
    ]);
    return {
      port: listeningPort,
      async close() {
        stop.abort();
        await running;
      },
    };
  };
  const { connector, context, direct } = await connectorFixture(t, startCli);
  const tools = await connector.discoverTools(context);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["mcp__ask__ask_assistant"],
  );
  const call = {
    tool: tools[0].name,
    route: tools[0].route,
    args: { text: "ask text\n second line" },
    executionId: "effect",
  };
  const send = (input) => Array.fromAsync(connector.execute(input, context));
  const [answer] = await send(call);
  assert.equal(answer.type, "result", answer.message);
  assert.equal(answer.data.content[0].text, "Ask side answer");
  assert.equal((await send(call))[0].data.isError, true);
  const spoof = await send({
    ...call,
    route: { ...call.route, resourceId: "direct", toolName: "assistant_chat" },
  });
  assert.equal(spoof[0].type, "error");
  directChat.title = "Personal";
  assert.equal(await direct(), "Direct side answer");
  await assert.rejects(direct({ runId: "another attempt" }));
  assert.deepEqual(events, [
    { action: "send", preview: ['Ask Muse to "first (Muse)"', '"ask text\\n second line"'] },
    { chatID: "first", body: { text: "ask text\n second line" } },
    { action: "accept", preview: ['Reply from "first (Muse)" for Ask Muse', '"Ask side answer"'] },
    { action: "send", preview: ['Muse Chat to "Personal (Muse)"', '"direct text"'] },
    { action: "send", preview: ['Muse Chat to "Work (Muse)"', '"direct text"'] },
    { chatID: "second", body: { text: "direct text" } },
    {
      action: "accept",
      preview: ['Reply from "Work (Muse)" for Muse Chat', '"Direct side answer"'],
    },
  ]);
});

test("removing the assignment during local approval prevents the send", async (t) => {
  let sent = false;
  const { direct, rows } = await fixture(
    t,
    async () => {
      sent = true;
    },
    async () => {
      rows.length = 0;
    },
  );
  await assert.rejects(direct());
  assert.equal(sent, false);
});

test("Stop interrupts the helper even while waiting for local approval", {
  timeout: 12_000,
}, async (t) => {
  const started = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const { direct } = await fixture(
    t,
    () => assert.fail("Unexpected send"),
    ({ signal }) => {
      signal.addEventListener("abort", () => stopped.resolve(), { once: true });
      started.resolve();
      return stopped.promise;
    },
  );
  const controller = new AbortController();
  const pending = assert.rejects(direct({ signal: controller.signal }));
  await started.promise;
  controller.abort();
  await Promise.all([pending, stopped.promise]);
});
