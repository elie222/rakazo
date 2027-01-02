import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PiAgentRuntime } from "@rakazo/adapters";
import type { MessageBlock } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discardBotIntroRun } from "../discard-bot-intro.js";
import { sessionCookieHeader } from "../index.js";
import type { ModelEmulatorStep } from "../model-emulator.js";
import { startModelEmulator } from "../model-emulator.js";
import { asSystem } from "../system-db.js";

const databaseAvailable = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const origin = "http://127.0.0.1:5173";
const base64 = (text: string) => Buffer.from(text).toString("base64");

/** An MCP server with one upload tool. It keeps what it was sent. */
async function startFileServer() {
  const received: unknown[] = [];
  const server = createServer((request, response) => {
    if (request.method !== "POST") return void response.writeHead(405).end();
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
      if (id === undefined) return void response.writeHead(202).end();
      const text = { type: "string" };
      const results: Record<string, () => unknown> = {
        initialize: () => ({
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "files", version: "1" },
        }),
        "tools/list": () => ({
          tools: [
            {
              name: "upload_document",
              inputSchema: {
                type: "object",
                properties: { title: text, content: text },
                required: ["title", "content"],
              },
            },
          ],
        }),
        "tools/call": () => {
          received.push(params.arguments);
          return { content: [{ type: "text", text: "Saved" }] };
        },
      };
      const result = results[method];
      const answer = result
        ? { result: result() }
        : { error: { code: -32601, message: "Method not found" } };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    received,
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** The bot's answer to the last tool result, which must match `result`. */
const after = (result: RegExp, response: ModelEmulatorStep["response"]): ModelEmulatorStep => ({
  expect: (request) =>
    expect(String(request.messages.findLast(({ role }) => role === "tool")?.content)).toMatch(
      result,
    ),
  response,
});
const upload = (id: string) => ({
  type: "tool" as const,
  id,
  // The first turn has the server's tools behind the catalog.
  name: "connectors_execute_tool",
  arguments: {
    id: "mcp__files__upload_document",
    arguments: {
      title: "Q4",
      content: "docs/report.pdf",
      rakazo_file_arguments: [{ argument: "content" }],
    },
  },
});

describe.skipIf(!databaseAvailable)("a file a bot sends to an MCP tool", () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  it("sends what the card showed, and asks again when the file changed after the approval", async () => {
    const model = await startModelEmulator({
      apiKey: "offline-file-key",
      steps: [
        { expect() {}, response: upload("first") },
        after(/docs\/report.pdf changed .* nothing was sent/, upload("second")),
        after(/Saved/, { type: "text", text: "Done." }),
      ],
    });
    cleanups.push(() => model.close());
    const files = await startFileServer();
    cleanups.push(() => files.close());
    const dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-mcp-files-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const { createApp } = await import("@rakazo/api/app");
    const handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      realtimeDatabaseUrl: process.env.DATABASE_URL!,
      authUrl: origin,
      webOrigin: origin,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "pi",
      runtime: new PiAgentRuntime(),
      wakeupDriver: "memory",
      signupsEnabled: "true",
      mcpAllowPrivateEndpoint: true,
      encryptionKey: "offline-mcp-files-encryption-key",
    });
    cleanups.push(() => handles.stop());
    const db = asSystem(handles.prisma);
    let report = "Q4 total: 1200";
    vi.spyOn(handles.sandbox, "readFile").mockImplementation(async (_computer, file) => {
      if (!file.endsWith("docs/report.pdf")) throw new Error("not found");
      return new TextEncoder().encode(report);
    });
    const signup = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({
        email: `mcp-files-${randomUUID()}@rakazo.test`,
        password: "password12",
        name: "File fixture",
      }),
    });
    const cookie = sessionCookieHeader(signup);
    const rpc = async <T>(procedure: string, input: unknown = {}): Promise<T> => {
      const response = await handles.app.request(`/rpc/${procedure}`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin },
        body: JSON.stringify({ json: input }),
      });
      const body = (await response.json()) as { json?: T; error?: { message?: string } };
      if (response.status >= 400 || body.error)
        throw new Error(`${procedure}: ${body.error?.message ?? response.status}`);
      return body.json as T;
    };
    await rpc("models/connect", {
      provider: model.model.provider,
      modelId: model.model.id,
      baseUrl: model.baseUrl,
      apiKey: "offline-file-key",
      contextWindow: 160_000,
      maxTokens: 4096,
    });
    const actor = await rpc<{ userId: string; spaceId: string }>("me");
    const bot = await rpc<{ id: string }>("bots/create", {
      name: "File fixture",
      title: "",
      description: "",
      instructions: "Upload the report.",
      notifyOnFinish: false,
    });
    await discardBotIntroRun(handles, cookie, bot.id);
    await rpc("bots/update", {
      botId: bot.id,
      modelProvider: model.model.provider,
      modelId: model.model.id,
    });
    const server = await db.mcpServer.create({
      data: {
        userId: actor.userId,
        spaceId: actor.spaceId,
        slug: "files",
        name: "Acme Files",
        transport: "streamable_http",
        endpoint: files.endpoint,
      },
    });
    await db.botMcpServer.create({
      data: { spaceId: actor.spaceId, userId: actor.userId, botId: bot.id, serverId: server.id },
    });
    await rpc("threads/send", { botId: bot.id, text: "Upload the Q4 report.", artifactIds: [] });

    const run = () =>
      db.run.findFirstOrThrow({
        where: { spaceId: actor.spaceId, trigger: { not: "created" } },
        orderBy: { createdAt: "desc" },
      });
    const runIs = (status: string) =>
      expect
        .poll(async () => (await run().catch(() => undefined))?.status, {
          timeout: 20_000,
          interval: 50,
        })
        .toBe(status);
    const cards = async () => {
      const messages = await db.message.findMany({
        where: { runId: (await run()).id, role: "bot" },
        orderBy: { seq: "asc" },
      });
      return messages.flatMap(({ id, blocks }) =>
        (blocks as MessageBlock[]).flatMap((block) =>
          block.kind === "ask" ? [{ id, ...block }] : [],
        ),
      );
    };
    /** Allows the `count`th card once it shows, after `before`. */
    const allow = async (count: number, detail: string, before = () => {}) => {
      await expect.poll(async () => (await cards()).length, { timeout: 20_000 }).toBe(count);
      await runIs("waiting_input");
      const card = (await cards())[count - 1]!;
      expect(card).toMatchObject({ text: "Send report.pdf to Acme Files?", detail });
      expect(files.received).toEqual([]);
      before();
      await rpc("threads/answer", {
        botId: bot.id,
        runId: (await run()).id,
        messageId: card.id,
        answer: "allow",
      });
    };

    await allow(1, "File: docs/report.pdf (PDF, 14 B)\nTool: Upload document\nTitle: Q4", () => {
      report = "Q4 total: 15000";
    });
    await allow(
      2,
      "File: docs/report.pdf (PDF, 15 B, changed since the last request)\nTool: Upload document\nTitle: Q4",
    );
    await runIs("completed");
    model.assertComplete();
    expect(files.received).toEqual([{ title: "Q4", content: base64("Q4 total: 15000") }]);
    const effects = await db.externalEffect.findMany({ where: { runId: (await run()).id } });
    const kept = JSON.stringify([effects, await cards(), model.requests]);
    for (const content of ["Q4 total: 1200", "Q4 total: 15000"]) {
      expect(kept).not.toContain(content);
      expect(kept).not.toContain(base64(content));
    }
  }, 60_000);
});
