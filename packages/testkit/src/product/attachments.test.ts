import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ThreadSnapshot } from "@rakazo/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { BotIntroHarness } from "../discard-bot-intro.js";
import { discardBotIntroFromCreate } from "../discard-bot-intro.js";
import { sessionCookieHeader } from "../index.js";
import { asSystem } from "../system-db.js";

type App = { request: (input: string, init?: RequestInit) => Response | Promise<Response> };

process.env.WAKEUP_DRIVER = "memory";
process.env.SANDBOX_PROVIDER = "fake";
process.env.AGENT_RUNTIME = "scripted";

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const describeAttachments = hasDb ? describe : describe.skip;
let botIntroHarness: BotIntroHarness | undefined;

describeAttachments("chat attachments", () => {
  let app: App;
  let stop: () => Promise<void>;
  const stamp = Date.now();
  let dataDir = "";
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-attachments-"));
    const { createApp } = await import("@rakazo/api/app");
    const handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
    });
    app = handles.app;
    stop = handles.stop;
    botIntroHarness = handles;
  });

  afterAll(async () => {
    try {
      await stop?.();
    } finally {
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("uploads, sends with image/file, and rejects invalid attachments", async () => {
    const cookie = await signup(app, `attachments-${stamp}@rakazo.test`, "Attachment User");
    const bot = await rpc<{ id: string }>(app, cookie, "bots/create", {
      name: "Attacher",
      title: "Attacher",
      description: "tests attachments",
      instructions: "",
      notifyOnFinish: true,
    });

    const image = await rpc<{ id: string; mimeType: string }>(app, cookie, "artifacts/create", {
      botId: bot.id,
      name: "pixel.png",
      mimeType: "image/png",
      contentBase64: tinyPng.toString("base64"),
    });
    const file = await rpc<{ id: string }>(app, cookie, "artifacts/create", {
      botId: bot.id,
      name: "notes.txt",
      mimeType: "text/plain",
      contentBase64: Buffer.from("hello attachment").toString("base64"),
    });

    await sendAndWait(app, cookie, bot.id, { text: "see this", artifactIds: [image.id] });
    let snapshot = await rpc<ThreadSnapshot>(app, cookie, "threads/get", { botId: bot.id });
    const imageMessage = snapshot.messages.find((message) =>
      message.blocks.some((block) => block.kind === "image"),
    );
    expect(imageMessage?.blocks).toEqual(
      expect.arrayContaining([
        { kind: "text", text: "see this" },
        expect.objectContaining({ kind: "image", artifactId: image.id, name: "pixel.png" }),
      ]),
    );

    await sendAndWait(app, cookie, bot.id, { artifactIds: [file.id] });
    snapshot = await rpc<ThreadSnapshot>(app, cookie, "threads/get", { botId: bot.id });
    const fileMessage = snapshot.messages.find((message) =>
      message.blocks.some((block) => block.kind === "file"),
    );
    expect(fileMessage?.blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "file", artifactId: file.id, name: "notes.txt" }),
      ]),
    );

    const fetched = await rpc<{ contentBase64: string }>(app, cookie, "artifacts/get", {
      botId: bot.id,
      artifactId: image.id,
    });
    expect(fetched.contentBase64).toBe(tinyPng.toString("base64"));

    const zipBytes = Buffer.from("PK\x03\x04zip");
    let zip!: { id: string; mimeType: string };
    for (const mimeType of [
      "application/zip",
      "application/x-zip-compressed",
      "application/x-zip",
      "multipart/x-zip",
      "application/octet-stream",
    ]) {
      zip = await rpc(app, cookie, "artifacts/create", {
        botId: bot.id,
        name: "bundle.ZIP",
        mimeType,
        contentBase64: zipBytes.toString("base64"),
      });
      expect(zip.mimeType).toBe("application/zip");
    }
    await sendAndWait(app, cookie, bot.id, { artifactIds: [zip.id] });
    snapshot = await rpc<ThreadSnapshot>(app, cookie, "threads/get", { botId: bot.id });
    const zipMessage = snapshot.messages.find((message) =>
      message.blocks.some((block) => block.kind === "file" && block.name === "bundle.ZIP"),
    );
    expect(zipMessage?.blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "file",
          artifactId: zip.id,
          mimeType: "application/zip",
          name: "bundle.ZIP",
        }),
      ]),
    );
    const fetchedZip = await rpc<{ contentBase64: string }>(app, cookie, "artifacts/get", {
      botId: bot.id,
      artifactId: zip.id,
    });
    expect(Buffer.from(fetchedZip.contentBase64, "base64")).toEqual(zipBytes);

    for (const [name, reportedTypes, expectedType] of [
      [
        "bundle.RAR",
        ["application/vnd.rar", "application/x-rar-compressed", "application/octet-stream"],
        "application/vnd.rar",
      ],
      [
        "bundle.7Z",
        ["application/x-7z-compressed", "application/x-7z", "application/octet-stream"],
        "application/x-7z-compressed",
      ],
    ] as const) {
      for (const mimeType of reportedTypes) {
        const archive = await rpc<{ id: string; mimeType: string }>(
          app,
          cookie,
          "artifacts/create",
          {
            botId: bot.id,
            name,
            mimeType,
            contentBase64: Buffer.from("archive").toString("base64"),
          },
        );
        expect(archive.mimeType).toBe(expectedType);
      }
    }

    const badMime = await raw(app, cookie, "artifacts/create", {
      botId: bot.id,
      name: "payload.exe",
      mimeType: "application/octet-stream",
      contentBase64: Buffer.from("nope").toString("base64"),
    });
    expect(badMime.status).toBeGreaterThanOrEqual(400);

    const oversize = await raw(app, cookie, "artifacts/create", {
      botId: bot.id,
      name: "big.zip",
      mimeType: "application/zip",
      contentBase64: Buffer.alloc(10 * 1024 * 1024 + 1, 1).toString("base64"),
    });
    expect(oversize.status).toBeGreaterThanOrEqual(400);
  });

  async function createUploadClient(emailPrefix: string, label: string) {
    const cookie = await signup(app, `${emailPrefix}-${stamp}@rakazo.test`, label);
    const bot = await rpc<{ id: string }>(app, cookie, "bots/create", {
      name: "Attacher",
      title: "Attacher",
      description: label,
      instructions: "",
      notifyOnFinish: true,
    });
    return async (name: string) => {
      const response = await raw(app, cookie, "artifacts/create", {
        botId: bot.id,
        name,
        mimeType: "text/plain",
        contentBase64: Buffer.from("hello attachment").toString("base64"),
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { json: { name: string; version: number } }).json;
    };
  }

  it("stores an upload whose name holds a NUL byte, and versions later ones by the stored name", async () => {
    const upload = await createUploadClient("attach-nul", "NUL Name User");

    // Postgres refuses a NUL in text, so the row keeps the name with it replaced.
    const first = await upload("notes\u0000.txt");
    expect(first.name).toBe("notes\uFFFD.txt");
    expect(first.version).toBe(1);
    // The lock and the lookup go by the stored name, so either spelling joins the same file.
    expect(await upload("notes\u0000.txt")).toMatchObject({ version: 2 });
    expect(await upload("notes\uFFFD.txt")).toMatchObject({ version: 3 });
  });

  it("keeps underscore and percent literal when matching artifact version families", async () => {
    const upload = await createUploadClient("attach-literal", "Literal Name User");

    // Underscore and percent are literal characters, never wildcards, even after stripping controls.
    expect(await upload("report-2026.txt")).toMatchObject({ name: "report-2026.txt", version: 1 });
    expect(await upload("report_\u202E2026.txt")).toMatchObject({
      name: "report_2026.txt",
      version: 1,
    });
    expect(await upload("report%2026.txt")).toMatchObject({ name: "report%2026.txt", version: 1 });
    expect(await upload("REPORT_2026.txt")).toMatchObject({ name: "REPORT_2026.txt", version: 2 });
  });

  it("attaches a workspace file into the thread", async () => {
    const cookie = await signup(app, `attach-thread-${stamp}@rakazo.test`, "Attach Thread User");
    const bot = await rpc<{ id: string }>(app, cookie, "bots/create", {
      name: "Attacher",
      title: "Attacher",
      description: "tests attach_file",
      instructions: "",
      notifyOnFinish: true,
    });
    await sendAndWait(app, cookie, bot.id, {
      text: "write notes/result.txt and attach it to the thread",
    });
    const snapshot = await rpc<ThreadSnapshot>(app, cookie, "threads/get", { botId: bot.id });
    const fileMessage = snapshot.messages.find((message) =>
      message.blocks.some((block) => block.kind === "file"),
    );
    const fileBlock = fileMessage?.blocks.find((block) => block.kind === "file");
    expect(fileBlock).toMatchObject({ kind: "file", name: "result.txt" });
    if (fileBlock?.kind !== "file") throw new Error("expected file block");
    const fetched = await rpc<{ contentBase64: string }>(app, cookie, "artifacts/get", {
      botId: bot.id,
      artifactId: fileBlock.artifactId,
    });
    expect(Buffer.from(fetched.contentBase64, "base64").toString("utf8")).toContain(
      "write notes/result.txt and attach it to the thread",
    );
  });
  it("persists server-owned reply previews, isolates threads, and handles deletion", async () => {
    const cookie = await signup(app, `replies-${stamp}@rakazo.test`, "Reply User");
    const otherCookie = await signup(app, `replies-other-${stamp}@rakazo.test`, "Other User");
    const bot = await rpc<{ id: string }>(app, cookie, "bots/create", {
      name: "Helper",
      title: "Helper",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await sendAndWait(app, cookie, bot.id, { text: "Parent first line\nSecond line" });
    let snapshot = await rpc<ThreadSnapshot>(app, cookie, "threads/get", { botId: bot.id });
    const parent = snapshot.messages.find((message) => message.role === "user")!;
    await sendAndWait(app, cookie, bot.id, { text: "A reply", replyToMessageId: parent.id });
    snapshot = await rpc<ThreadSnapshot>(app, cookie, "threads/get", { botId: bot.id });
    const reply = snapshot.messages.find((message) =>
      message.blocks.some((block) => block.kind === "text" && block.text === "A reply"),
    )!;
    expect(reply.replyToMessageId).toBe(parent.id);
    expect(reply.replyQuote).toBe("Parent first line");
    const me = await rpc<{ userId: string }>(app, cookie, "me");
    expect(reply.replyPreview).toEqual({
      role: "user",
      author: { id: me.userId, name: "Reply User" },
      text: "Parent first line",
    });
    const event = await asSystem(botIntroHarness!.prisma).event.findFirst({
      where: {
        threadId: snapshot.threadId,
        type: "thread.message.created",
        payload: { path: ["messageId"], equals: reply.id },
      },
    });
    expect(event?.payload).toMatchObject({
      replyPreview: { role: "user", text: "Parent first line" },
    });

    const denied = await raw(app, otherCookie, "threads/send", {
      botId: bot.id,
      text: "Unauthorized",
      replyToMessageId: parent.id,
    });
    expect(denied.status).toBeGreaterThanOrEqual(400);
    const otherBot = await rpc<{ id: string }>(app, cookie, "bots/create", {
      name: "Other",
      title: "Other",
      description: "",
      instructions: "",
      notifyOnFinish: true,
    });
    await sendAndWait(app, cookie, otherBot.id, {
      text: "Foreign target",
      replyToMessageId: parent.id,
    });
    const otherThread = await rpc<ThreadSnapshot>(app, cookie, "threads/get", {
      botId: otherBot.id,
    });
    const foreignReply = otherThread.messages.find((message) => message.role === "user")!;
    expect(foreignReply.replyToMessageId).toBeUndefined();
    expect(foreignReply.replyPreview).toBeNull();
    expect(foreignReply.replyQuote).toBe("");

    await asSystem(botIntroHarness!.prisma).message.delete({ where: { id: parent.id } });
    snapshot = await rpc<ThreadSnapshot>(app, cookie, "threads/get", { botId: bot.id });
    const deletedReply = snapshot.messages.find((message) => message.id === reply.id)!;
    expect(deletedReply.replyToMessageId).toBeUndefined();
    expect(deletedReply.replyPreview).toBeNull();
    expect(deletedReply.replyQuote).toBe("Parent first line");
    await sendAndWait(app, cookie, bot.id, { text: "Deleted target", replyToMessageId: parent.id });
    snapshot = await rpc<ThreadSnapshot>(app, cookie, "threads/get", { botId: bot.id });
    const missingReply = snapshot.messages.find((message) =>
      message.blocks.some((block) => block.kind === "text" && block.text === "Deleted target"),
    );
    expect(missingReply?.replyToMessageId).toBeUndefined();
    expect(missingReply?.replyPreview).toBeNull();
  });

  it("saves the quotes a reply stacks with their comments and refuses one from another thread", async () => {
    const cookie = await signup(app, `stacked-${stamp}@rakazo.test`, "Stacked User");
    const createBot = (name: string) =>
      rpc<{ id: string }>(app, cookie, "bots/create", {
        name,
        title: name,
        description: "",
        instructions: "",
        notifyOnFinish: true,
      });
    const bot = await createBot("Stacker");
    const otherBot = await createBot("Elsewhere");
    await sendAndWait(app, cookie, bot.id, { text: "First point about pricing" });
    await sendAndWait(app, cookie, bot.id, { text: "Second point about launch dates" });
    await sendAndWait(app, cookie, otherBot.id, { text: "A point from another chat" });
    const userMessage = async (botId: string, text: string) =>
      (await rpc<ThreadSnapshot>(app, cookie, "threads/get", { botId })).messages.find((message) =>
        message.blocks.some((block) => block.kind === "text" && block.text === text),
      )!;
    const first = await userMessage(bot.id, "First point about pricing");
    const second = await userMessage(bot.id, "Second point about launch dates");
    const foreign = await userMessage(otherBot.id, "A point from another chat");

    const quoted = {
      text: "Both of these",
      replyToMessageId: first.id,
      replyQuote: "pricing",
      replyQuoteComment: "  too high  ",
    };
    await expect(
      rpc(app, cookie, "threads/send", {
        botId: bot.id,
        ...quoted,
        extraReplyQuotes: [{ messageId: foreign.id, text: "another chat" }],
      }),
    ).rejects.toThrow("A quoted passage is no longer in its message.");
    await sendAndWait(app, cookie, bot.id, {
      ...quoted,
      extraReplyQuotes: [{ messageId: second.id, text: "launch dates", comment: "too late" }],
    });

    const reply = await userMessage(bot.id, "Both of these");
    expect(reply.replyQuote).toBe("pricing");
    expect(reply.replyQuoteComment).toBe("too high");
    expect(reply.extraReplyQuotes).toEqual([
      { messageId: second.id, role: "user", text: "launch dates", comment: "too late" },
    ]);
  });
});

async function signup(app: App, email: string, name: string) {
  const response = await app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
    body: JSON.stringify({ email, password: "test-password-123", name }),
  });
  expect(response.status).toBeLessThan(400);
  return sessionCookieHeader(response);
}

async function rpc<T>(app: App, cookie: string, proc: string, body: unknown = {}): Promise<T> {
  const res = await raw(app, cookie, proc, body);
  const text = await res.text();
  const parsed = JSON.parse(text) as { json?: T; error?: { message?: string } };
  if (res.status >= 400 || parsed.error) {
    throw new Error(`${proc} ${res.status}: ${parsed.error?.message ?? text}`);
  }
  return discardBotIntroFromCreate(botIntroHarness, cookie, proc, parsed.json as T);
}

async function raw(app: App, cookie: string, proc: string, body: unknown) {
  return app.request(`/rpc/${proc}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      origin: "http://127.0.0.1:5173",
    },
    body: JSON.stringify({ json: body }),
  });
}

async function sendAndWait(
  app: App,
  cookie: string,
  botId: string,
  input: {
    text?: string;
    artifactIds?: string[];
    replyToMessageId?: string;
    replyQuote?: string;
    replyQuoteComment?: string;
    extraReplyQuotes?: Array<{ messageId: string; text: string; comment?: string }>;
  },
) {
  await rpc(app, cookie, "threads/send", { botId, ...input });
  await waitFor(
    app,
    cookie,
    botId,
    (snap) => !snap.run || ["completed", "failed", "cancelled"].includes(snap.run.status),
  );
}

async function waitFor(
  app: App,
  cookie: string,
  botId: string,
  pred: (snap: ThreadSnapshot) => boolean,
) {
  return vi.waitFor(
    async () => {
      const last = await rpc<ThreadSnapshot>(app, cookie, "threads/get", { botId });
      if (pred(last)) return last;
      throw new Error(`timeout waiting for thread: ${JSON.stringify(last)}`);
    },
    { timeout: 20_000, interval: 100 },
  );
}
