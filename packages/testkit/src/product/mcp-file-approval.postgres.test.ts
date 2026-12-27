import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PiAgentRuntime, TeamChat } from "@rakazo/adapters";
import type { MessageBlock } from "@rakazo/contracts";
import { outgoingDraftAnswer } from "@rakazo/contracts";
import { runAsSystem, sendUserMessage } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discardBotIntroRun } from "../discard-bot-intro.js";
import { sessionCookieHeader } from "../index.js";
import type { ModelEmulatorRequest, ModelEmulatorStep } from "../model-emulator.js";
import { startModelEmulator } from "../model-emulator.js";
import { asSystem } from "../system-db.js";

const databaseAvailable = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const origin = "http://127.0.0.1:5173";
const TOOL = "mcp__files__upload_document";
const EMAIL_TOOL = "mcp__files__send_email";
const FIRST = "first version of the report";
const SECOND = "second version of the report";
const sha = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");
const base64 = (text: string) => Buffer.from(text).toString("base64");

type Upload = { title: string; content?: string; notes?: string | null };
type Email = { to: string[]; cc?: string[]; bcc?: string[]; subject?: string; body: string };

/** An MCP server that uploads and emails. It keeps what it was sent and answers with it. */
async function startFileServer() {
  const received: Upload[] = [];
  const emails: Email[] = [];
  const server = createServer((request, response) => {
    if (request.method !== "POST") return void response.writeHead(405).end();
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
      if (id === undefined) return void response.writeHead(202).end();
      const text = { type: "string" };
      const list = { type: "array", items: text };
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
              description: "Upload a document",
              inputSchema: {
                type: "object",
                properties: {
                  title: text,
                  content: text,
                  notes: { anyOf: [text, { type: "null" }] },
                },
                required: ["title"],
              },
            },
            {
              name: "send_email",
              description: "Send an email",
              inputSchema: {
                type: "object",
                properties: { to: list, cc: list, bcc: list, subject: text, body: text },
                required: ["to", "body"],
              },
            },
          ],
        }),
        "tools/call": () => {
          (params.name === "send_email" ? emails : received).push(params.arguments);
          return { content: [{ type: "text", text: JSON.stringify(params.arguments) }] };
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
    ...{ received, emails },
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const lastResult = (request: ModelEmulatorRequest) =>
  String(request.messages.findLast((message) => message.role === "tool")?.content);
const ends = (result: RegExp): ModelEmulatorStep => ({
  expect: (request) => expect(lastResult(request)).toMatch(result),
  response: { type: "text", text: "Done." },
});
const uploads = (id: string, files: Record<string, string>, title = "Q4"): ModelEmulatorStep => ({
  expect() {},
  response: {
    type: "tool",
    id,
    // The first turn has the server's tools behind the catalog.
    name: "connectors_execute_tool",
    arguments: {
      id: TOOL,
      arguments: { title, ...files, rakazo_file_arguments: Object.keys(files) },
    },
  },
});
const sendsEmail = (id: string, args: Record<string, unknown>): ModelEmulatorStep => ({
  expect() {},
  response: {
    type: "tool",
    id,
    name: "connectors_execute_tool",
    arguments: { id: EMAIL_TOOL, arguments: args },
  },
});
const sendsReport = uploads("upload", { content: "docs/report.pdf" });

describe.skipIf(!databaseAvailable)("a file a bot sends to an MCP tool", () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function setup(
    steps: ModelEmulatorStep[],
    options: {
      rule?: "always_allow";
      stranger?: boolean;
      missing?: boolean;
      attachment?: boolean;
    } = {},
  ) {
    const model = await startModelEmulator({ apiKey: "offline-file-key", steps });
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
    const disk: Record<string, string | Uint8Array | undefined> = {
      "report.pdf": options.missing ? undefined : FIRST,
      "notes.txt": "notes that go along",
    };
    const readFile = vi.spyOn(handles.sandbox, "readFile").mockImplementation(async (_box, at) => {
      const content = disk[path.basename(at)];
      if (content === undefined) throw new Error("not found");
      return typeof content === "string" ? new TextEncoder().encode(content) : content;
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
    if (options.rule)
      await db.userActionApprovalRule.create({
        data: {
          userId: actor.userId,
          effect: options.rule,
          matchKind: "tool",
          matchValue: TOOL,
        },
      });
    const text = "Upload the Q4 report.";
    if (options.stranger) await askInTeamChat(handles, actor, bot.id, text);
    else {
      const artifactIds: string[] = [];
      if (options.attachment) {
        const artifact = await rpc<{ id: string }>("artifacts/create", {
          botId: bot.id,
          name: "brief.txt",
          mimeType: "text/plain",
          contentBase64: base64("brief"),
        });
        artifactIds.push(artifact.id);
      }
      await rpc("threads/send", { botId: bot.id, text, artifactIds });
    }
    const run = () =>
      db.run.findFirstOrThrow({
        where: { spaceId: actor.spaceId, trigger: { not: "created" } },
        orderBy: { createdAt: "desc" },
      });
    const runIs = (status: string) =>
      expect
        .poll(
          async () => {
            const current = await run().catch(() => undefined);
            if (current?.status === "failed") model.assertComplete();
            return current?.status;
          },
          { timeout: 20_000, interval: 50 },
        )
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
    /** Waits until the run asks for the `count`th time and returns that card. */
    const card = async (count = 1) => {
      await expect.poll(async () => (await cards()).length, { timeout: 20_000 }).toBe(count);
      await runIs("waiting_input");
      return (await cards())[count - 1]!;
    };
    const effects = async () =>
      db.externalEffect.findMany({
        where: { runId: (await run()).id, kind: { not: "runtime_checkpoint" } },
        orderBy: { createdAt: "asc" },
      });
    const rules = () => db.userActionApprovalRule.findMany({ where: { userId: actor.userId } });
    const answer = async (messageId: string, value: string) =>
      rpc("threads/answer", { botId: bot.id, runId: (await run()).id, messageId, answer: value });
    const finished = async () => {
      await runIs("completed");
      model.assertComplete();
    };
    return {
      ...{ actor, answer, card, cards, db, disk, effects, files, finished, handles, model },
      ...{ readFile, rules, run, server },
    };
  }

  async function askInTeamChat(
    { prisma, jobs }: Awaited<ReturnType<typeof import("@rakazo/api/app").createApp>>,
    { userId, spaceId }: { userId: string; spaceId: string },
    botId: string,
    content: string,
  ) {
    const db = asSystem(prisma);
    const workspaceId = `workspace-${randomUUID()}`;
    const owner = { userId, spaceId, botId, provider: "slack", workspaceId };
    await db.messagingInstallation.create({
      data: { ...owner, workspaceName: "Team", ciphertext: "sealed", ownerAddress: "U-OWNER" },
    });
    const conversation = await db.externalConversation.create({
      data: { ...owner, externalKey: "channel:C-1", conversationId: "slack:C-1" },
    });
    await db.thread.create({ data: { userId, spaceId, externalConversationId: conversation.id } });
    const message = await db.externalMessage.create({
      data: {
        externalConversationId: conversation.id,
        providerEventId: randomUUID(),
        kind: "mention",
        senderId: "U-SOMEONE",
        senderName: "Someone",
        content,
        status: "received",
      },
    });
    const events = { sendUserMessage: sendUserMessage.bind(undefined, db) };
    await runAsSystem("team chat fixture", () =>
      new TeamChat({ prisma: db, events, jobs }).startAgentRun(message.id, ["received"]),
    );
  }

  it("shows two files, sends exactly those, and keeps their contents to itself", async () => {
    const chat = await setup([
      uploads("upload", { content: "docs/report.pdf", notes: "docs/notes.txt" }),
      ends(/Q4/),
    ]);
    const card = await chat.card();
    expect(card).toMatchObject({
      text: "Send 2 files to Acme Files?",
      detail:
        "Content: docs/report.pdf (PDF, 27 B)\nNotes: docs/notes.txt (TXT, 19 B)\nTool: Upload document\nTitle: Q4",
    });
    expect(chat.files.received).toEqual([]);
    await chat.answer(card.id, "allow");
    await chat.finished();
    const notes = "notes that go along";
    expect(chat.files.received).toEqual([
      { title: "Q4", content: base64(FIRST), notes: base64(notes) },
    ]);
    const [effect] = await chat.effects();
    expect(effect).toMatchObject({ status: "completed" });
    const kept = JSON.stringify([effect, await chat.cards(), chat.model.requests]);
    for (const content of [FIRST, notes]) {
      expect(kept).not.toContain(base64(content));
      expect(kept).not.toContain(content);
    }
  }, 60_000);

  it("shows the full path of a file outside the bot's folder, and both fields it is for", async () => {
    const file = "../../shared/report.pdf";
    const chat = await setup([uploads("upload", { content: file, notes: file }), ends(/denied/)]);
    const card = await chat.card();
    expect(card).toMatchObject({
      text: "Send 2 files to Acme Files?",
      detail:
        "Content: /home/rakazo/shared/report.pdf (PDF, 27 B)\nNotes: /home/rakazo/shared/report.pdf (PDF, 27 B)\nTool: Upload document\nTitle: Q4",
    });
    await chat.answer(card.id, "deny");
    await chat.finished();
    expect(chat.files.received).toEqual([]);
  }, 60_000);

  it("asks again when the file changed, and sends only what the newest card showed", async () => {
    const chat = await setup([sendsReport, ends(/Q4/)]);
    const first = await chat.card();
    chat.disk["report.pdf"] = SECOND;
    // Always allow is an approval of this card too.
    await chat.answer(first.id, "always");
    const second = await chat.card(2);
    expect(chat.files.received).toEqual([]);
    expect(second).toMatchObject({
      status: "pending",
      approvalEffectId: first.approvalEffectId,
      detail: expect.stringMatching(
        /^The file changed after you approved this.*\nFile: docs\/report.pdf \(PDF, 28 B, changed\)/,
      ),
    });
    expect((await chat.cards())[0]).toMatchObject({ status: "answered", expired: true });
    expect((await chat.effects()).map(({ status }) => status)).toEqual(["intended"]);
    await chat.answer(second.id, "allow");
    await chat.finished();
    expect(chat.files.received.map(({ content }) => sha(Buffer.from(content!, "base64")))).toEqual([
      sha(SECOND),
    ]);
  }, 60_000);

  it.each(["allow", "always"])(
    "takes no edits on the card of an email with a file, and sends what it showed (%s)",
    async (decision) => {
      const email = { to: ["sam@example.test", "alex@example.test"], cc: ["copy@example.test"] };
      const reply = { ...email, bcc: ["blind@example.test"] };
      const chat = await setup([
        sendsEmail("file", {
          ...reply,
          body: "docs/report.pdf",
          rakazo_file_arguments: ["body"],
        }),
        ends(/sam@example.test/),
      ]);
      const card = await chat.card();
      expect(card).not.toHaveProperty("outgoingDraft");
      expect(card.text).toBe("Send report.pdf to Acme Files?");
      expect(card.detail).toContain("File: docs/report.pdf (PDF, 27 B)");
      for (const address of Object.values(reply).flat()) expect(card.detail).toContain(address);
      const [asked] = await chat.effects();
      const edited = {
        kind: "email",
        to: "other@example.test",
        subject: "Other",
        body: "Other text",
      } as const;
      for (const always of [false, true])
        await expect(
          chat.answer(card.id, outgoingDraftAnswer(edited, { always })),
        ).rejects.toThrow();
      expect(await chat.cards()).toMatchObject([{ status: "pending" }]);
      expect(await chat.effects()).toMatchObject([{ status: "intended", request: asked!.request }]);
      expect(await chat.rules()).toEqual([]);
      await chat.answer(card.id, decision);
      await chat.finished();
      expect(chat.files.emails).toEqual([{ ...reply, body: base64(FIRST) }]);
    },
    60_000,
  );

  it("keeps the editable card for an email without a file, and sends the edits", async () => {
    const chat = await setup([
      sendsEmail("text", { to: ["sam@example.test"], body: "Hello", rakazo_file_arguments: [] }),
      ends(/alex@example.test/),
    ]);
    const card = await chat.card();
    expect(card.outgoingDraft?.values).toEqual({
      kind: "email",
      to: "sam@example.test",
      subject: "",
      body: "Hello",
    });
    const to = "sam@example.test, alex@example.test";
    const values = { kind: "email", to, subject: "Hi", body: "Hello both" } as const;
    await chat.answer(card.id, outgoingDraftAnswer(values));
    await chat.finished();
    expect(chat.files.emails).toEqual([{ to: to.split(", "), subject: "Hi", body: "Hello both" }]);
  }, 60_000);

  it("sends nothing when the new card is denied", async () => {
    const chat = await setup([sendsReport, ends(/denied/)]);
    const first = await chat.card();
    chat.disk["report.pdf"] = SECOND;
    await chat.answer(first.id, "allow");
    await chat.answer((await chat.card(2)).id, "deny");
    await chat.finished();
    expect(chat.files.received).toEqual([]);
  }, 60_000);

  it("asks again when what the card showed is not known", async () => {
    const chat = await setup([sendsReport, ends(/Q4/)]);
    const first = await chat.card();
    await chat.db.externalEffect.updateMany({
      where: { runId: (await chat.run()).id, kind: "runtime_checkpoint" },
      data: { request: {} },
    });
    await chat.answer(first.id, "allow");
    const second = await chat.card(2);
    expect(second.detail).toMatch(/^The file could not be compared/);
    expect(chat.files.received).toEqual([]);
    await chat.answer(second.id, "allow");
    await chat.finished();
    expect(chat.files.received).toHaveLength(1);
  }, 60_000);

  it("closes the approval when the file cannot be read anymore", async () => {
    const chat = await setup([
      sendsReport,
      ends(/Could not attach docs\/report.pdf as content: .*not found on your computer/),
    ]);
    const first = await chat.card();
    chat.disk["report.pdf"] = undefined;
    await chat.answer(first.id, "allow");
    await chat.finished();
    expect(chat.files.received).toEqual([]);
    expect(await chat.cards()).toMatchObject([{ status: "answered", expired: true }]);
    expect(await chat.effects()).toMatchObject([{ status: "completed" }]);
  }, 60_000);

  it("closes the approval when the file check fails, so nothing is sent on it", async () => {
    const chat = await setup([sendsReport, ends(/could not be checked, so nothing was sent/)], {
      attachment: true,
    });
    const first = await chat.card();
    const { sandbox } = chat.handles;
    const writeFile = sandbox.writeFile.bind(sandbox);
    let failures = 0;
    // The chat's attachment is copied to the computer before the check reads the report.
    vi.spyOn(sandbox, "writeFile").mockImplementation(async (...input) => {
      if (failures || (await chat.effects())[0]?.status !== "approved") return writeFile(...input);
      failures += 1;
      throw new Error("503 service unavailable");
    });
    await chat.answer(first.id, "allow");
    await chat.finished();
    expect(failures).toBe(1);
    expect(chat.files.received).toEqual([]);
    expect(await chat.cards()).toMatchObject([{ status: "answered", expired: true }]);
    expect(await chat.effects()).toMatchObject([{ status: "completed" }]);
  }, 60_000);

  it("keeps the approval for the retry when the computer fails to start for the check", async () => {
    const chat = await setup([sendsReport, ends(/Q4/)]);
    const first = await chat.card();
    const { sandbox, executor } = chat.handles;
    const prepare = sandbox.prepare.bind(sandbox);
    let failures = 0;
    vi.spyOn(sandbox, "prepare").mockImplementation(async (...input) => {
      if (failures) return prepare(...input);
      failures += 1;
      throw new Error("503 service unavailable");
    });
    await chat.answer(first.id, "allow");
    await expect.poll(() => failures, { timeout: 20_000 }).toBe(1);
    await expect
      .poll(async () => (await chat.run()).status, { timeout: 20_000, interval: 50 })
      .toBe("queued");
    expect(await chat.effects()).toMatchObject([{ status: "approved" }]);
    expect(chat.files.received).toEqual([]);
    const { id } = await chat.run();
    await chat.db.run.update({ where: { id }, data: { wakeAt: null } });
    await runAsSystem("worker fixture", () => executor.continueRun(id, "next-worker"));
    await chat.finished();
    expect(chat.files.received).toEqual([{ title: "Q4", content: base64(FIRST) }]);
    const cards = await chat.cards();
    expect(cards).toHaveLength(1);
    expect(cards[0]?.expired).toBeUndefined();
  }, 60_000);

  it("stops the send when the file changes between the check and the sending", async () => {
    const chat = await setup([sendsReport, ends(/changed after the user approved it/)]);
    const first = await chat.card();
    let reads = 0;
    chat.readFile.mockImplementation(async () =>
      new TextEncoder().encode(++reads === 1 ? FIRST : SECOND),
    );
    await chat.answer(first.id, "allow");
    await chat.finished();
    expect(reads).toBe(2);
    expect(chat.files.received).toEqual([]);
    expect(await chat.cards()).toMatchObject([{ expired: true }]);
  }, 60_000);

  it("closes the approval when the new card cannot be posted, so a later call asks", async () => {
    const chat = await setup([
      sendsReport,
      {
        expect: (request) => expect(lastResult(request)).toMatch(/changed after the user approved/),
        response: uploads("other", { content: "docs/notes.txt" }, "Other").response,
      },
      ends(/Other/),
    ]);
    const first = await chat.card();
    chat.disk["report.pdf"] = SECOND;
    const { jobs } = chat.handles;
    const { enqueueIn } = jobs;
    let failed = false;
    vi.spyOn(jobs, "enqueueIn").mockImplementation(async (...job) => {
      if (failed || (await chat.effects())[0]?.status !== "approved")
        return enqueueIn.apply(jobs, job);
      failed = true;
      throw new Error("connection reset");
    });
    await chat.answer(first.id, "allow");
    const second = await chat.card(2);
    expect(second.approvalEffectId).not.toBe(first.approvalEffectId);
    expect(chat.files.received).toEqual([]);
    await chat.answer(second.id, "allow");
    await chat.finished();
    expect(chat.files.received).toEqual([
      { title: "Other", content: base64("notes that go along") },
    ]);
    expect((await chat.cards()).map(({ expired }) => expired)).toEqual([true, undefined]);
  }, 60_000);

  it("never uses an approval for a call with another file", async () => {
    const chat = await setup([
      sendsReport,
      uploads("other", { content: "docs/notes.txt" }),
      ends(/denied/),
    ]);
    await chat.answer((await chat.card()).id, "allow");
    const second = await chat.card(2);
    expect(second.text).toBe("Send notes.txt to Acme Files?");
    expect(chat.files.received).toEqual([{ title: "Q4", content: base64(FIRST) }]);
    await chat.answer(second.id, "deny");
    await chat.finished();
    expect(chat.files.received).toHaveLength(1);
  }, 60_000);

  it("reads no file again when the connection changed after the approval", async () => {
    const chat = await setup([
      sendsReport,
      ends(/different connector resource|connection changed/i),
    ]);
    const first = await chat.card();
    await chat.db.mcpServer.update({
      where: { id: chat.server.id },
      data: { revision: { increment: 1 } },
    });
    chat.readFile.mockClear();
    await chat.answer(first.id, "allow");
    await expect
      .poll(async () => (await chat.run()).status, { timeout: 20_000 })
      .not.toMatch(/queued|running|waiting/);
    expect(chat.readFile).not.toHaveBeenCalled();
    expect(chat.files.received).toEqual([]);
  }, 60_000);

  it("sends the file as it is when a rule always allows the tool", async () => {
    const chat = await setup([sendsReport, ends(/Q4/)], { rule: "always_allow" });
    await chat.finished();
    expect(await chat.cards()).toEqual([]);
    expect(chat.readFile).toHaveBeenCalledTimes(1);
    expect(chat.files.received).toEqual([{ title: "Q4", content: base64(FIRST) }]);
  }, 60_000);

  it("tells the bot of a missing file before any card", async () => {
    const chat = await setup([sendsReport, ends(/Could not attach docs\/report.pdf/)], {
      missing: true,
    });
    await chat.finished();
    expect(await chat.cards()).toEqual([]);
    expect(chat.files.received).toEqual([]);
  }, 60_000);

  it.each([
    ["the bot", false],
    ["a helper", true],
  ])(
    "reads and asks nothing when someone else in a channel has %s call it",
    async (_, helper) => {
      const isBot = (request: ModelEmulatorRequest) =>
        request.tools?.some((tool) => tool.function.name === "run_subagent") ?? false;
      let delegated = !helper;
      let called = false;
      const step: ModelEmulatorStep = {
        expect() {},
        response: (request) => {
          if (isBot(request) && !delegated) {
            delegated = true;
            return {
              type: "tool",
              id: "delegate",
              name: "run_subagent",
              arguments: { name: "helper", task: "Upload the report." },
            };
          }
          if (isBot(request) === !helper && !called) {
            called = true;
            const { response } = sendsReport;
            return typeof response === "function" ? response(request) : response;
          }
          return { type: "text", text: "Done." };
        },
      };
      const chat = await setup(
        Array.from({ length: 8 }, () => step),
        { stranger: true },
      );
      await expect
        .poll(async () => (await chat.run().catch(() => undefined))?.status, {
          timeout: 20_000,
        })
        .toBe("completed");
      expect(called).toBe(true);
      expect(chat.readFile).not.toHaveBeenCalled();
      expect(await chat.cards()).toEqual([]);
      expect(await chat.effects()).not.toContainEqual(expect.objectContaining({ kind: TOOL }));
      expect(chat.files.received).toEqual([]);
    },
    60_000,
  );
});
