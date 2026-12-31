import { deferred, flush } from "@rakazo/core/test-async";
import { expect, it, onTestFinished, vi } from "vitest";
import { createMiniChat } from "./controller.js";
import type { MiniChatUpdate } from "./protocol.js";

const first = {
  id: "a",
  name: "Studio",
  spaceId: "design",
  threadId: "one",
  preview: "",
  color: "blue",
  unread: true,
  notifyOnFinish: true,
};
const second = { ...first, id: "b", name: "Travel", threadId: "two" };
const studio = { botId: first.id, threadId: first.threadId };
const travel = { botId: second.id, threadId: second.threadId };
const anchor = { x: 45, y: -820, width: 24, height: 30 };

function textMessage(seq: number, text: string, threadId = first.threadId) {
  return { id: `m${seq}`, seq, threadId, role: "bot", blocks: [{ kind: "text", text }] };
}

function snapshot(
  target: typeof studio,
  page: { cursor: number; messages: object[]; olderCursor?: number; padding?: string },
) {
  return Response.json({
    json: { ...target, spaceId: first.spaceId, olderCursor: null, run: null, ...page },
  });
}

async function connect({ spaceId = "design", streamReplies = false, paused = false } = {}) {
  let bots = [first, second, { ...first, id: "not-here", spaceId: "other" }];
  let refusal = paused ? "SPACE_PAUSED" : undefined;
  let delayedSettings: Promise<Response | undefined> | undefined;
  let receive!: (value: unknown) => void;
  let crash!: () => void;
  const stop = vi.fn();
  const failed = vi.fn();
  const reveal = vi.fn();
  const coverTray = vi.fn();
  const photo = vi.fn<(request: Request) => Promise<Response>>();
  const packets: MiniChatUpdate[] = [];
  const requests: {
    path: string;
    headers: Headers;
    input: { botId?: string } | undefined;
    signal: AbortSignal;
  }[] = [];
  const nextPage = new Map<string, Response | Promise<Response | undefined>>();
  const history = vi.fn<() => Response>();
  const head = vi.fn<(botId: string) => Promise<string>>(
    async (id) => bots.find((b) => b.id === id)!.threadId,
  );
  let previewSource: "page" | "background" | undefined;
  let notifications!: ReadableStreamDefaultController<Uint8Array>;
  let threadEvents!: ReadableStreamDefaultController<Uint8Array>;
  const send = vi.fn<() => Promise<number | Response>>();
  const upload = vi.fn<() => Promise<void>>();
  const chat = createMiniChat({
    origin: "https://chat.example.test",
    spaceId,
    anchor: () => anchor,
    changed: () => {},
    failed,
    reveal,
    previewSource: () => previewSource,
    coverTray,
    start(input, fail) {
      receive = input;
      crash = fail;
      return {
        write(packet) {
          packets.push(packet);
          return true;
        },
        stop,
      };
    },
    async fetch(url, init) {
      const { pathname } = new URL(url);
      const request = new Request(url, init);
      if (!pathname.startsWith("/rpc/")) return photo(request);
      const path = pathname.slice(5);
      const input = JSON.parse((await request.text()) || "{}").json;
      requests.push({ path, headers: request.headers, input, signal: request.signal });
      if (path.endsWith("/subscribe")) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              if (path === "notifications/subscribe") notifications = c;
              if (path === "threads/subscribe") threadEvents = c;
              request.signal.addEventListener("abort", () => c.error(request.signal.reason), {
                once: true,
              });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      const reply = (json: unknown) => Response.json({ json });
      if (refusal && (path === "bots/list" || (path === "me" && refusal === "SPACE_PAUSED")))
        return Response.json(
          { json: { defined: false, code: refusal, status: 403, message: "Unavailable" } },
          { status: 403 },
        );
      if (path === "me") {
        const result = reply({
          userId: "viewer",
          spaceId: "design",
          chatPreferences: { streamReplies, notificationSounds: true },
        });
        const pending = delayedSettings;
        delayedSettings = undefined;
        return (await pending) ?? result;
      }
      if (path === "bots/list") return reply(bots);
      if (path === "threads/head") return reply({ threadId: await head(input.botId), cursor: 4 });
      if (path === "threads/messages") return history();
      if (path === "threads/get") {
        const bot = bots.find((b) => b.id === input.botId)!;
        const response = nextPage.get(bot.id);
        nextPage.delete(bot.id);
        if (response) {
          const page = await response;
          if (page) return page;
        }
        return snapshot(
          { botId: bot.id, threadId: bot.threadId },
          { cursor: 4, messages: [textMessage(4, "ready", bot.threadId)] },
        );
      }
      if (path === "threads/send") {
        const seq = await send();
        return seq instanceof Response ? seq : reply({ seq });
      }
      if (path === "artifacts/create") {
        await upload();
        return reply({ id: `stored-${input.clientNonce}` });
      }
      return reply({ ok: true });
    },
  });
  onTestFinished(chat.dispose);
  await flush();
  return {
    chat,
    packets,
    requests,
    nextPage,
    updates<T extends MiniChatUpdate["type"]>(type: T) {
      return packets.filter((p): p is Extract<MiniChatUpdate, { type: T }> => p.type === type);
    },
    calls: (path: string) => requests.filter((request) => request.path === path),
    hold(botId: string) {
      const gate = deferred<Response | undefined>();
      nextPage.set(botId, gate.promise);
      return (response?: Response) => gate.resolve(response);
    },
    loads(botId: string) {
      return requests.filter((r) => r.path === "threads/get" && r.input?.botId === botId);
    },
    stop,
    failed,
    reveal,
    photo,
    history,
    head,
    send,
    upload,
    ready: () => receive({ type: "ready" }),
    coverTray,
    crash: () => crash(),
    action: (data: object) => receive({ session: packets[0]?.session, ...data }),
    frame(data: object, stream = notifications) {
      stream.enqueue(
        new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ json: data })}\n\n`),
      );
    },
    threadEvent(seq: number, type: string, payload: object = {}, target = studio) {
      this.frame(
        { ...target, spaceId: first.spaceId, runId: "run", seq, type, payload },
        threadEvents,
      );
    },
    async beginReply(target: typeof studio, delta: string) {
      this.action({ type: "select", ...target });
      await flush();
      this.threadEvent(5, "run.started", {}, target);
      this.threadEvent(6, "thread.progress", { delta }, target);
      await flush();
      return this.updates("thread").at(-1);
    },
    holdSettings() {
      const gate = deferred<Response | undefined>();
      delayedSettings = gate.promise;
      return (response?: Response) => gate.resolve(response);
    },
    disconnectAndChangePreferences(enabled: boolean) {
      notifications.close();
      streamReplies = enabled;
    },
    setStreamReplies(enabled: boolean) {
      streamReplies = enabled;
      // A paused Space receives roster signals but misses account preference changes.
      if (refusal !== "SPACE_PAUSED") this.frame({ type: "preferences" });
      return flush();
    },
    setBots(next: typeof bots | "SPACE_PAUSED" | "FORBIDDEN") {
      refusal = typeof next === "string" ? next : undefined;
      if (Array.isArray(next)) bots = next;
      this.frame({ type: "roster" });
      return flush();
    },
    set previewSource(source: typeof previewSource) {
      previewSource = source;
    },
  };
}

async function readyPanel() {
  const panel = await connect();
  panel.ready();
  return panel;
}

it("returns the status image to Electron if a panel vanishes during the avatar flight", async () => {
  const f = await readyPanel();
  f.action({ type: "tray", session: "old", covered: true });
  expect(f.coverTray).not.toHaveBeenCalled();
  f.action({ type: "tray", covered: true });
  expect(f.coverTray).toHaveBeenLastCalledWith(true);
  const beforeClose = f.packets.length;
  f.action({ type: "tray", session: "old", covered: false, nonce: "old-close" });
  expect(f.packets).toHaveLength(beforeClose);
  f.action({ type: "tray", covered: false, nonce: "close-1" });
  expect(f.coverTray).toHaveBeenLastCalledWith(false);
  expect(f.packets.at(-1)).toEqual({
    type: "restored",
    session: f.packets[0]?.session,
    nonce: "close-1",
  });
  f.action({ type: "tray", covered: true });
  f.crash();
  f.action({ type: "tray", covered: true });
  expect(f.coverTray).toHaveBeenLastCalledWith(false);
});

it("uses the signed-in Space without a web client and pins reads and sends to the selected thread", async () => {
  const f = await connect();
  expect(f.chat.toggle()).toBe(false);
  f.ready();
  expect(f.packets[0]).toMatchObject({
    type: "roster",
    bots: [{ id: "a", icon: expect.stringMatching(/^data:image\/svg\+xml;base64,/) }, { id: "b" }],
  });
  expect(JSON.stringify(f.packets)).not.toContain("viewer");
  expect(f.chat.toggle()).toBe(true);
  f.action({ type: "select", ...studio });
  await flush();
  expect(f.updates("thread")[0]).toMatchObject({
    type: "thread",
    threadId: "one",
    messages: [{ text: "ready" }],
  });
  f.action({ ...studio, type: "read", displayedSeq: 5 });
  f.action({ ...studio, type: "read", displayedSeq: 4 });
  const send = { ...studio, type: "send", nonce: "n", text: "Hello" };
  f.send.mockResolvedValueOnce(5);
  f.action({ ...send, session: "expired" });
  f.action({ ...send, threadId: "another" });
  f.action(send);
  await flush();
  expect(f.calls("threads/markRead").map((r) => r.input)).toEqual([
    { botId: "a", expectedThreadId: "one", displayedSeq: 4 },
  ]);
  expect(f.calls("threads/send").map((r) => r.input)).toEqual([
    { botId: "a", expectedThreadId: "one", clientNonce: "n", text: "Hello" },
  ]);
  for (const req of f.requests) {
    expect(req.headers.get("x-rakazo-space-id")).toBe("design");
    expect(req.headers.get("x-rakazo-expected-user-id")).toBe(
      req === f.requests[0] ? null : "viewer",
    );
  }
  expect(f.packets.at(-1)).toMatchObject({ type: "sent", nonce: "n", seq: 5 });
  f.action({ type: "open", ...studio });
  expect(f.reveal).toHaveBeenCalledWith("a");
  f.action({ type: "close" });
  expect(f.calls("threads/subscribe")[0]?.signal.aborted).toBe(true);
});

it("sends attachments with their message and offers a refused picture as a file", async () => {
  const f = await readyPanel();
  expect(f.updates("roster")[0]?.attachments).toMatchObject({
    types: { ".png": "image/png" },
    maxBytes: 10 * 1024 * 1024,
    maxCount: 4,
  });
  f.action({ type: "select", ...studio });
  await flush();
  const attach = {
    ...studio,
    type: "attach",
    nonce: "picture",
    name: "chart.png",
    data: "AAAA",
  };
  const send = { ...studio, type: "send", nonce: "n", text: "", files: ["picture"] };
  f.send.mockResolvedValueOnce(
    Response.json(
      {
        json: {
          defined: false,
          code: "CONFLICT",
          status: 409,
          message: "Refused",
          data: { reason: "model_image_input_unsupported" },
        },
      },
      { status: 409 },
    ),
  );
  f.action(attach);
  f.action(send);
  await flush();
  expect(f.calls("artifacts/create").map((r) => r.input)).toEqual([
    {
      botId: "a",
      expectedThreadId: "one",
      clientNonce: "picture",
      name: "chart.png",
      mimeType: "image/png",
      contentBase64: "AAAA",
    },
  ]);
  expect(f.updates("uploaded")).toMatchObject([{ nonce: "picture", artifactId: "stored-picture" }]);
  expect(f.updates("error")).toMatchObject([{ nonce: "n", imageRefused: true }]);
  f.send.mockResolvedValueOnce(5);
  f.action(attach);
  f.action({ ...send, asFile: true });
  await flush();
  const message = { botId: "a", expectedThreadId: "one", clientNonce: "n", text: "" };
  expect(f.calls("threads/send").map((r) => r.input)).toEqual([
    { ...message, artifactIds: ["stored-picture"], imageHandling: "confirm" },
    { ...message, artifactIds: ["stored-picture"], imageHandling: "file" },
  ]);
  expect(f.updates("sent")).toHaveLength(1);
});

it("never sends a message without one of its attachments", async () => {
  const f = await readyPanel();
  f.action({ type: "select", ...studio });
  await flush();
  f.upload.mockRejectedValueOnce(new Error("offline"));
  f.action({ ...studio, type: "attach", nonce: "lost", name: "report.pdf", data: "AAAA" });
  f.action({ ...studio, type: "send", nonce: "first", text: "Hello", files: ["lost"] });
  f.action({ ...studio, type: "attach", nonce: "tool", name: "tool.exe", data: "AAAA" });
  f.action({ ...studio, type: "send", nonce: "second", text: "Hello", files: ["tool"] });
  await flush();
  expect(f.calls("artifacts/create")).toHaveLength(1);
  expect(f.calls("threads/send")).toHaveLength(0);
  expect(f.updates("error").map((packet) => packet.nonce)).toEqual(
    expect.arrayContaining(["first", "second"]),
  );
});

it("delivers a retry receipt to the original bot after switching chats", async () => {
  const f = await readyPanel();
  f.nextPage.set(first.id, snapshot(studio, { cursor: 0, messages: [] }));
  f.action({ type: "select", ...studio });
  await flush();
  const retry = deferred<number>();
  f.send.mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(retry.promise);
  const send = { ...studio, type: "send", nonce: "first", text: "Hello" };
  f.action(send);
  await flush();
  expect(f.updates("error")).toMatchObject([{ botId: first.id, nonce: "first" }]);
  f.action(send);
  await flush();
  f.action({ type: "select", ...travel });
  retry.resolve(0);
  await flush();
  expect(f.updates("sent")).toMatchObject([{ botId: first.id, nonce: "first", seq: 0 }]);
});

it("keeps order stable on roster changes and drops stale replies when the account changes", async () => {
  const f = await readyPanel();
  await f.setBots([second, { ...first, unread: false }]);
  expect(f.packets.at(-1)).toMatchObject({ bots: [{ id: "a", unread: false }, { id: "b" }] });
  f.action({ type: "select", ...travel });
  await flush();
  const sent = deferred<number>();
  f.send.mockReturnValueOnce(sent.promise);
  f.action({ type: "send", ...travel, text: "held", nonce: "old" });
  await flush();
  f.chat.dispose();
  sent.resolve(5);
  f.action({ type: "open", ...travel });
  await flush();
  expect(f.updates("sent")).toHaveLength(0);
  expect(f.reveal).not.toHaveBeenCalled();
  for (const req of f.requests.filter(
    (r) => r.path.endsWith("/subscribe") || r.path === "threads/send",
  ))
    expect(req.signal.aborted).toBe(true);
});

it("refuses a different Space returned by an older server before requesting any chats", async () => {
  const f = await connect({ spaceId: "other" });
  expect(f.requests.map((r) => r.path)).toEqual(["me"]);
  expect(f.failed).toHaveBeenCalledOnce();
  expect(f.chat.ready).toBe(false);
});

it("replaces a paused startup feed with an account-pinned subscription on resume", async () => {
  const f = await connect({ paused: true });
  const startup = f.calls("notifications/subscribe")[0]!;
  expect(startup?.signal.aborted).toBe(false);
  expect(f.calls("bots/list")).toHaveLength(0);
  await f.setBots([first]);
  expect(startup.signal.aborted).toBe(true);
  const live = f.calls("notifications/subscribe").at(-1)!;
  expect(live.signal.aborted).toBe(false);
  expect(live.headers.get("x-rakazo-expected-user-id")).toBe("viewer");
  expect(live.headers.get("x-rakazo-space-id")).toBe(first.spaceId);
  f.ready();
  expect(f.chat.toggle()).toBe(true);
});

it("stops the current chat while paused and restores the new roster on resume", async () => {
  const f = await readyPanel();
  f.action({ type: "select", ...studio });
  await flush();
  await f.setBots("SPACE_PAUSED");
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.calls("threads/subscribe")[0]?.signal.aborted).toBe(true);
  expect(f.failed).not.toHaveBeenCalled();
  expect(f.calls("notifications/subscribe").at(-1)?.signal.aborted).toBe(false);
  f.frame({ type: "organizations" });
  await flush();
  f.ready();
  expect(f.chat.ready).toBe(false);
  await f.setStreamReplies(true);
  await f.setBots([second]);
  f.ready();
  expect(f.chat.toggle()).toBe(true);
  expect(f.updates("roster").at(-1)?.bots).toMatchObject([{ id: second.id }]);
  const resumed = await f.beginReply(travel, "Resumed");
  expect(resumed?.messages.at(-1)?.text).toBe("Resumed");
});

it("retires the account on a roster refusal unrelated to a Space pause", async () => {
  const f = await readyPanel();
  await f.setBots("FORBIDDEN");
  expect(f.failed).toHaveBeenCalledOnce();
  expect(f.calls("notifications/subscribe")[0]?.signal.aborted).toBe(true);
  expect(f.chat.ready).toBe(false);
});

it("applies a streaming preference change to in-flight replies and later chats", async () => {
  const f = await readyPanel();
  const pending = await f.beginReply(studio, "First");
  expect(pending?.running).toBe(true);
  await f.setStreamReplies(true);
  expect(f.updates("thread").at(-1)?.messages.at(-1)?.text).toBe("First");
  expect(f.calls("me").at(-1)?.headers.get("x-rakazo-expected-user-id")).toBe("viewer");
  expect(f.calls("threads/subscribe")).toHaveLength(1);
  expect(f.calls("bots/list")).toHaveLength(1);
  const switched = await f.beginReply(travel, "Second");
  expect(switched?.messages.at(-1)?.text).toBe("Second");
  await f.setStreamReplies(false);
  expect(f.updates("thread").at(-1)).toMatchObject({ ...travel, running: true, messages: [] });
});

it("keeps a preference change and a roster change arriving during the same account read", async () => {
  const f = await readyPanel();
  const pending = await f.beginReply(studio, "Draft");
  const release = f.holdSettings();
  await f.setStreamReplies(true);
  await f.setStreamReplies(false);
  await f.setBots([first]);
  release();
  await flush();
  expect(f.updates("thread").at(-1)).toBe(pending);
  expect(f.updates("roster").at(-1)?.bots).toMatchObject([{ id: first.id }]);
});

it("does not let a queued roster refresh mask a change of account", async () => {
  const f = await readyPanel();
  const release = f.holdSettings();
  await f.setStreamReplies(true);
  await f.setBots([first]);
  release(Response.json({ json: { userId: "another", spaceId: first.spaceId } }));
  await flush();
  expect(f.failed).toHaveBeenCalledOnce();
  expect(f.chat.ready).toBe(false);
  expect(f.calls("bots/list")).toHaveLength(1);
});

it("retries a failed preference read on the next signal without losing the roster change", async () => {
  const f = await readyPanel();
  await f.beginReply(studio, "In progress");
  const release = f.holdSettings();
  await f.setStreamReplies(true);
  await f.setBots([first]);
  release(new Response(null, { status: 503 }));
  await flush();
  expect(f.updates("thread").at(-1)?.messages.at(-1)?.text).toBe("In progress");
  expect(f.updates("roster").at(-1)?.bots).toMatchObject([{ id: first.id }]);
});

it("catches up streaming preferences missed while the account feed was disconnected", async () => {
  const f = await readyPanel();
  await f.beginReply(studio, "In progress");
  vi.useFakeTimers();
  try {
    f.disconnectAndChangePreferences(true);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(f.calls("notifications/subscribe")).toHaveLength(2);
    expect(f.updates("thread").at(-1)?.messages.at(-1)?.text).toBe("In progress");
  } finally {
    vi.useRealTimers();
  }
});

it("warms only adjacent chats and never treats a finished preview as a live send or read target", async () => {
  const f = await readyPanel();
  await f.setBots([
    { ...first, preview: "A **short**\npreview" },
    { ...second, preview: second.threadId },
    ...["c", "d", "e"].map((id) => ({ ...first, id, threadId: id })),
  ]);
  const bots = f.updates("roster").at(-1)!.bots;
  expect(bots[0]?.preview).toBe("A short preview");
  expect(bots[1]?.preview).toBeUndefined();
  expect(f.loads("b")).toHaveLength(0);
  f.action({ type: "select", botId: "c", threadId: "c" });
  await flush();
  expect(f.loads("a")).toHaveLength(0);
  expect(f.loads("e")).toHaveLength(0);
  expect(f.updates("preview")).toMatchObject([
    { ...travel, canSend: false, hasMore: false, displayedSeq: null },
    { botId: "d" },
  ]);
  expect(f.calls("threads/subscribe")).toMatchObject([{ input: { botId: "c" } }]);
  const release = f.hold("b");
  f.action({ type: "select", ...travel });
  f.action({ ...travel, type: "read", displayedSeq: 4 });
  f.action({ ...travel, type: "send", nonce: "n", text: "early" });
  await flush();
  expect(f.loads("b")).toHaveLength(2);
  expect(f.calls("threads/markRead")).toHaveLength(0);
  expect(f.calls("threads/send")).toHaveLength(0);
  release();
  await flush();
  expect(f.updates("thread").at(-1)).toMatchObject({
    ...travel,
    canSend: true,
  });
});

it("shares unfinished page reads across rapid reversals and subscribes only to the final choice", async () => {
  const f = await readyPanel();
  const releaseA = f.hold("a");
  const releaseB = f.hold("b");
  f.action({ type: "select", ...studio });
  await flush();
  for (const target of [travel, studio, travel]) f.action({ type: "select", ...target });
  releaseA();
  releaseB();
  await flush();
  expect(f.loads("a")).toHaveLength(1);
  expect(f.loads("b")).toHaveLength(1);
  expect(f.updates("thread")).toMatchObject([{ botId: "b" }]);
  expect(f.updates("preview")).toMatchObject([{ botId: "a" }]);
  expect(f.calls("threads/subscribe")).toMatchObject([{ input: { botId: "b" } }]);
});

it("cancels stale neighbors on thread rotation and panel close even when transport finishes late", async () => {
  const f = await readyPanel();
  const releaseOld = f.hold("b");
  f.action({ type: "select", ...studio });
  await flush();
  const releaseNew = f.hold("b");
  await f.setBots([first, { ...second, threadId: "rotated" }]);
  expect(f.loads("b")[0]?.signal.aborted).toBe(true);
  releaseOld();
  await flush();
  f.action({ type: "close" });
  expect(f.loads("b")[1]?.signal.aborted).toBe(true);
  releaseNew();
  await flush();
  expect(f.updates("preview")).toHaveLength(0);
  expect(f.updates("error")).toHaveLength(0);
});

it.each([
  { status: 200, loads: 2, expected: { type: "thread", botId: "b", canSend: true } },
  { status: 403, loads: 1, expected: { type: "error", botId: "b" } },
])(
  "retries an oversized preview only if access was allowed (HTTP $status)",
  async ({ status, loads, expected }) => {
    const f = await readyPanel();
    const release = f.hold("b");
    f.action({ type: "select", ...studio });
    await flush();
    f.action({ type: "select", ...travel });
    release(Response.json({}, { status, headers: { "content-length": "3000000" } }));
    await flush();
    expect(f.loads("b")).toHaveLength(loads);
    expect(f.packets.at(-1)).toMatchObject(expected);
    expect(f.calls("threads/head")).toHaveLength(0);
  },
);

it("discards stale receipts and panel actions when a bot changes threads", async () => {
  const f = await readyPanel();
  f.action({ type: "select", ...studio });
  await flush();
  const feed = f.calls("threads/subscribe")[0]!;
  const sent = deferred<number>();
  f.send.mockReturnValueOnce(sent.promise);
  f.action({ type: "send", ...studio, text: "held", nonce: "old" });
  const changed = { ...second, updatedAt: "2026-12-27T00:11:00Z" };
  await f.setBots([first, changed]);
  expect(f.loads("b")).toHaveLength(2);
  expect(f.updates("roster").at(-1)?.bots).toMatchObject([{}, { updatedAt: changed.updatedAt }]);
  await f.setBots([{ ...first, threadId: "new" }, changed]);
  expect(feed.signal.aborted).toBe(true);
  sent.resolve(5);
  f.action({ type: "select", ...studio });
  f.action({ type: "select", botId: "a" });
  f.action({ type: "open", ...studio });
  await flush();
  expect(f.updates("sent")).toHaveLength(0);
  expect(f.loads("a")).toHaveLength(1);
  expect(f.reveal).not.toHaveBeenCalled();
});

it("skips stale read receipts after a server rotation or a switch during the head check", async () => {
  const f = await readyPanel();
  f.action({ type: "select", ...studio });
  await flush();
  f.head.mockResolvedValueOnce("replacement");
  f.action({ type: "read", ...studio, displayedSeq: 4 });
  await flush();
  const late = deferred<string>();
  f.head.mockReturnValueOnce(late.promise);
  f.action({ type: "read", ...studio, displayedSeq: 4 });
  await flush();
  f.action({ type: "select", ...travel });
  late.resolve("one");
  await flush();
  expect(f.head).toHaveBeenCalledTimes(2);
  expect(f.calls("threads/markRead")).toHaveLength(0);
});

it("only accepts sequence zero for an actual first live message", async () => {
  const f = await readyPanel();
  for (const messages of [[], [{ ...textMessage(0, "hello"), role: "user" }]]) {
    f.nextPage.set("a", snapshot(studio, { cursor: 0, messages }));
    f.action({ type: "select", ...studio });
    await flush();
    const thread = f.updates("thread").at(-1);
    expect(thread?.displayedSeq).toBe(messages.length ? 0 : null);
    expect(thread?.messages[0]?.seq).toBe(messages.length ? 0 : undefined);
    f.action({ type: "read", ...studio, displayedSeq: 0 });
    await flush();
    expect(f.calls("threads/markRead")).toHaveLength(messages.length);
  }
});

it("sends only the changing reply until an edit or a new selection invalidates the prefix", async () => {
  const f = await connect({ streamReplies: true });
  f.ready();
  f.previewSource = "page";
  expect(f.chat.alert("one", "Review pending", "completion", false)).toBe(true);
  await flush();
  f.action({ type: "select", ...studio });
  await flush();
  f.threadEvent(5, "run.started");
  f.threadEvent(6, "thread.progress", { delta: "Hel" });
  f.threadEvent(7, "thread.progress", { delta: "lo" });
  f.threadEvent(8, "thread.progress", { thinkingDelta: "hidden" });
  f.threadEvent(9, "thread.progress", { reset: true });
  const edited = textMessage(4, "Edited");
  f.threadEvent(10, "thread.message.updated", { ...edited, messageId: edited.id });
  await flush();
  f.nextPage.set("a", snapshot(studio, { cursor: 10, messages: [edited] }));
  f.action({ type: "select", ...studio });
  await flush();
  const pages = f.updates("thread");
  expect(pages[1]).toMatchObject({ running: true, separateNotice: true });
  expect(pages[2]?.separateNotice).toBeUndefined();
  expect(pages.map(({ retained, messages }) => [retained, messages.map((m) => m.text)])).toEqual([
    [undefined, ["ready"]],
    [1, []],
    [1, ["Hel"]],
    [1, ["Hello"]],
    [1, []],
    [undefined, ["Edited"]],
    [undefined, ["Edited"]],
  ]);
});

it("distinguishes a retryable pagination error from loss of access to the chat", async () => {
  const f = await readyPanel();
  const message = textMessage(5, "latest");
  f.nextPage.set("a", snapshot(studio, { cursor: 5, olderCursor: 5, messages: [message] }));
  f.action({ type: "select", ...studio });
  await flush();
  const feed = f.calls("threads/subscribe")[0]!;
  f.history
    .mockReturnValueOnce(new Response(null, { status: 503 }))
    .mockReturnValueOnce(
      Response.json({
        json: { threadId: "one", olderCursor: 4, messages: [{ ...message, id: "old", seq: 4 }] },
      }),
    )
    .mockReturnValueOnce(new Response(null, { status: 403 }));
  const older = { type: "older", ...studio };
  f.action(older);
  await flush();
  expect(f.packets.at(-1)).toMatchObject({ type: "error", older: true });
  expect(feed.signal.aborted).toBe(false);
  f.action(older);
  await flush();
  expect(f.packets.at(-1)).toMatchObject({
    type: "thread",
    messages: [{ id: "old" }, { id: message.id }],
  });
  f.action(older);
  await flush();
  expect(f.packets.at(-1)?.type).toBe("error");
  expect(f.updates("error").at(-1)?.older).toBeUndefined();
  expect(feed.signal.aborted).toBe(true);
});

const webp = "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/vz0AAA=";
const icon = `data:image/webp;base64,${webp}`;
const file = `/api/v1/bot-avatars/design/a/${"a".repeat(32)}`;
const uploaded = () =>
  new Response(Buffer.from(webp, "base64"), { headers: { "content-type": "image/webp" } });

function expectImageRequest(request: Request, path: string) {
  expect(request.url).toBe(`https://chat.example.test${path}`);
  expect(request.credentials).toBe("include");
  expect(request.redirect).toBe("error");
  expect(request.headers.get("x-rakazo-space-id")).toBe("design");
  expect(request.headers.get("x-rakazo-expected-user-id")).toBe("viewer");
}

function withPictures() {
  const photo = { kind: "image", artifactId: "photo", name: "sample.webp", mimeType: "image/webp" };
  return snapshot(studio, {
    cursor: 5,
    messages: [
      { id: "m", role: "bot", seq: 4, threadId: "one", blocks: [photo, photo] },
      {
        id: "n",
        role: "user",
        seq: 5,
        threadId: "one",
        blocks: [
          { kind: "text", text: "Caption" },
          { ...photo, kind: "file", artifactId: "other", size: 44 },
          { ...photo, artifactId: "https://unrelated.example.test/image" },
          { ...photo, artifactId: ".." },
          { ...photo, artifactId: "vector", mimeType: "image/svg+xml" },
        ],
      },
    ],
  });
}

const picture = { type: "image", ...studio, messageId: "m", artifactId: "photo" };

it("loads only requested pictures from the visible live message using the signed-in Space", async () => {
  const f = await readyPanel();
  const pending = deferred<Response>();

  f.nextPage.set("a", withPictures());
  f.action({ type: "select", ...travel });
  await flush();
  f.action(picture);
  f.nextPage.set("a", withPictures());
  f.action({ type: "select", ...studio });
  f.action(picture);
  await flush();
  expect(f.packets.find((p) => p.type === "thread" && p.botId === "a")).toMatchObject({
    messages: [
      { text: "", images: ["photo"] },
      { text: "Caption", images: ["other"] },
    ],
  });
  f.threadEvent(6, "run.started");
  await flush();
  expect(f.updates("thread").at(-1)).toMatchObject({ retained: 2, messages: [] });
  for (const override of [
    { session: "expired" },
    { threadId: "old" },
    { botId: "b" },
    { messageId: "n" },
    { artifactId: "other" },
    { artifactId: "unknown" },
    { messageId: "n", artifactId: ".." },
  ])
    f.action({ ...picture, ...override });
  await flush();
  expect(f.photo).not.toHaveBeenCalled();
  f.photo.mockReturnValue(pending.promise);
  f.action(picture);
  f.action(picture);
  await flush();
  expect(f.photo).toHaveBeenCalledOnce();
  expectImageRequest(f.photo.mock.calls[0]![0], "/api/artifacts/photo?botId=a");
  pending.resolve(uploaded());
  await flush();
  expect(f.updates("image")).toEqual([{ ...picture, session: f.packets[0]?.session, data: icon }]);
  expect(f.calls("threads/markRead")).toHaveLength(0);
});

it("returns a fallback for unusable pictures and cancels pending bytes on a bot switch", async () => {
  const f = await readyPanel();
  const pending = deferred<Response>();

  f.nextPage.set("a", withPictures());
  f.action({ type: "select", ...studio });
  await flush();
  const oversized = uploaded();
  oversized.headers.set("content-length", "4194305");
  const truncated = uploaded();
  truncated.headers.set("content-length", "2000");
  const mismatched = uploaded();
  mismatched.headers.set("content-type", "image/png");
  const redirected = Object.defineProperty(uploaded(), "redirected", { value: true });
  const attempts = [
    oversized,
    truncated,
    mismatched,
    redirected,
    new Response(null, { status: 403 }),
  ];
  for (const response of attempts) {
    f.photo.mockResolvedValueOnce(response);
    f.action(picture);
    await flush();
  }
  const failures = f.updates("image");
  expect(failures).toHaveLength(attempts.length);
  expect(failures.every((p) => p.data === undefined)).toBe(true);
  f.photo.mockReturnValue(pending.promise);
  f.action(picture);
  await flush();
  f.action({ type: "select", ...travel });
  expect(f.photo.mock.calls.at(-1)![0].signal.aborted).toBe(true);
  pending.resolve(uploaded());
  await flush();
  expect(f.updates("image")).toEqual(failures);
  expect(f.failed).not.toHaveBeenCalled();
});

it("shows inline photos immediately and fetches only the current bot's version once per scope", async () => {
  const f = await readyPanel();
  const pending = deferred<Response>();

  f.photo.mockReturnValue(pending.promise);
  const bots = [
    { ...first, color: file },
    { ...second, color: icon },
  ];
  await f.setBots(bots);
  expect(f.packets.at(-1)).toMatchObject({
    bots: [
      { id: "a", threadId: "one", icon: expect.stringMatching(/^data:image\/svg\+xml;base64,/) },
      { id: "b", threadId: "two", icon, photo: true },
    ],
  });
  expectImageRequest(f.photo.mock.calls[0]![0], file);
  await f.setBots(bots);
  pending.resolve(uploaded());
  await flush();
  expect(f.packets.at(-1)).toMatchObject({
    bots: [
      { icon, photo: true },
      { icon, photo: true },
    ],
  });
  await f.setBots([{ ...bots[0]!, unread: !first.unread }, bots[1]!]);
  const metadata = f.updates("roster").at(-1)!.bots;
  expect(metadata).toMatchObject([{ unread: !first.unread, reuseIcon: true }, { reuseIcon: true }]);
  expect(metadata.every((bot) => !bot.icon)).toBe(true);
  await f.setBots([bots[0]!, second]);
  expect(f.updates("roster").at(-1)!.bots[1]).toMatchObject({
    icon: expect.stringMatching(/^data:image\/svg\+xml;base64,/),
  });
  await f.setBots([{ ...bots[0]!, threadId: "rotated" }]);
  expect(f.packets.at(-1)).toMatchObject({ bots: [{ threadId: "rotated", icon, photo: true }] });
  expect(f.photo).toHaveBeenCalledOnce();
  expect(JSON.stringify(f.packets)).not.toContain("/api/v1/");
});

it("drops stale photo responses and never fetches arbitrary or mismatched references", async () => {
  const f = await readyPanel();
  const pending = deferred<Response>();

  f.photo.mockReturnValue(pending.promise);
  await f.setBots([{ ...first, color: file }]);
  for (const color of [
    file.replace("/design/", "/other/"),
    file.replace("/a/", "/b/"),
    `https://other.example.test${file}`,
    `${file}?x`,
    `data:image/png;base64,${webp}`,
    "data:image/svg+xml;base64,PHN2Zy8+",
  ]) {
    await f.setBots([{ ...first, color }]);
    expect(f.packets.at(-1)).toMatchObject({
      bots: [{ id: "a", icon: expect.stringMatching(/^data:image\/svg\+xml;base64,/) }],
    });
  }
  pending.resolve(uploaded());
  await flush();
  expect(f.photo).toHaveBeenCalledOnce();
  expect(JSON.stringify(f.packets)).not.toContain(webp);
  expect(f.chat.ready).toBe(true);
});

it("keeps the silhouette on a rejected file and aborts loads with the signed-in scope", async () => {
  const f = await readyPanel();
  const pending = deferred<Response>();

  const large = uploaded();
  large.headers.set("content-length", "300000");
  const mislabeled = uploaded();
  mislabeled.headers.set("content-type", "image/jpeg");
  const redirected = Object.defineProperty(uploaded(), "redirected", { value: true });
  f.photo
    .mockResolvedValueOnce(large)
    .mockResolvedValueOnce(mislabeled)
    .mockResolvedValueOnce(redirected)
    .mockReturnValue(pending.promise);
  for (const version of ["0", "1", "2", "3"]) {
    await f.setBots([{ ...first, color: file.slice(0, -32) + version.repeat(32) }]);
  }
  expect(f.photo).toHaveBeenCalledTimes(4);
  expect(f.failed).not.toHaveBeenCalled();
  expect(JSON.stringify(f.packets)).not.toContain(webp);
  expect(f.packets.at(-1)).toMatchObject({
    bots: [{ id: "a", icon: expect.stringMatching(/^data:image\/svg\+xml;base64,/) }],
  });
  f.chat.dispose();
  pending.resolve(uploaded());
  expect(f.photo.mock.calls.at(-1)![0].signal.aborted).toBe(true);
});

it("keeps every bot selectable when photos exceed the roster byte budget", async () => {
  const f = await readyPanel();
  const bytes = Buffer.alloc(140_000);
  bytes.write(webp, "base64");
  const color = `data:image/webp;base64,${bytes.toString("base64")}`;
  await f.setBots(
    Array.from({ length: 24 }, (_, index) => ({
      ...first,
      id: `bot-${index}`,
      threadId: `thread-${index}`,
      color,
    })),
  );
  const packet = f.updates("roster").at(-1)!;
  expect(Buffer.byteLength(JSON.stringify(packet))).toBeLessThan(4 * 1024 * 1024);
  const { bots } = packet;
  expect(bots).toHaveLength(24);
  expect(bots[0]?.photo).toBe(true);
  expect(bots.at(-1)).toMatchObject({
    id: "bot-23",
    icon: expect.stringMatching(/^data:image\/svg\+xml;base64,/),
  });
});

const alert = { kind: "completion", spaceId: first.spaceId, ...studio, body: "Finished" };

it("can turn previews off without losing ordinary notifications or manual chat", async () => {
  const f = await readyPanel();
  expect(f.chat.alert("one", "Hello", "message", false)).toBe(false);
  expect(f.chat.alert("one", "Finished", "completion", false)).toBe(false);
  f.frame({ type: "alert", alert });
  await flush();
  expect(f.loads("a")).toHaveLength(0);
  expect(f.updates("alert")).toHaveLength(0);
  expect(f.chat.toggle()).toBe(true);
  f.action({ type: "close" });
  f.previewSource = "background";
  f.frame({ type: "alert", alert });
  await flush();
  expect(f.updates("alert")).toMatchObject([{ sound: true }]);
  f.action({ type: "close" });
  f.previewSource = undefined;
  f.frame({ type: "alert", alert });
  await flush();
  expect(f.updates("alert")).toHaveLength(1);
  f.previewSource = "page";
  expect(f.chat.alert("one", "Hello", "message", false)).toBe(true);
  expect(f.packets.at(-1)).toMatchObject({ type: "alert", ...studio, text: "Hello" });
});

it("avoids duplicate previews and uses server alerts when macOS releases the hidden page", async () => {
  const f = await readyPanel();
  f.previewSource = "page";
  f.frame({ type: "alert", alert });
  await flush();
  expect(f.packets).toHaveLength(1);
  expect(f.chat.alert("unknown", "Finished", "completion", false)).toBe(false);
  expect(f.chat.alert("one", "Finished", "completion", false)).toBe(true);
  expect(f.chat.alert("two", "Important", "message", false)).toBe(false);
  f.action({ type: "close" });
  f.previewSource = "background";
  expect(f.chat.alert("one", "Finished", "completion", false)).toBe(false);
  for (const change of [
    { kind: "help" },
    { spaceId: "another" },
    { groupId: "crew" },
    { threadId: "old" },
    {},
  ])
    f.frame({ type: "alert", alert: { ...alert, ...change } });
  await flush();
  expect(f.updates("alert")).toHaveLength(2);
  expect(f.packets.at(-2)).toMatchObject({
    botId: "a",
    threadId: "one",
    text: "Finished",
    anchor,
  });
  expect(f.packets.at(-1)).toMatchObject({ botId: "a", type: "preview", canSend: false });
  f.frame({ type: "alert", alert: { ...alert, body: "Another completion" } });
  await flush();
  expect(f.packets.at(-2)).toMatchObject({
    type: "alert",
    threadId: "one",
    text: "Another completion",
  });
  expect(f.packets.at(-1)).toMatchObject({ type: "preview", botId: "a" });
  f.crash();
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.failed).toHaveBeenCalledOnce();
  f.previewSource = "page";
  expect(f.chat.alert("one", "Fallback", "message", false)).toBe(false);
});

it("leaves completion notices to the browser while the panel is showing a conversation", async () => {
  const f = await readyPanel();
  f.previewSource = "page";
  f.action({ type: "select", ...studio });
  await flush();
  expect(f.updates("thread")).toMatchObject([{ type: "thread", threadId: "one" }]);
  expect(f.chat.alert("one", "Review pending", "completion", false)).toBe(false);
  f.action({ type: "close" });
  expect(f.chat.alert("one", "Review pending", "completion", false)).toBe(true);
});

it("preserves a non-message completion without inventing a transcript row", async () => {
  const f = await readyPanel();
  f.previewSource = "page";
  expect(f.chat.alert("one", "Review pending", "completion", false)).toBe(true);
  await flush();
  expect(f.packets.at(-1)).toMatchObject({
    type: "preview",
    separateNotice: true,
    messages: [{ text: "ready" }],
  });
  f.nextPage.set("a", snapshot(studio, { cursor: 0, messages: [] }));
  expect(f.chat.alert("one", "Review pending", "completion", false)).toBe(true);
  await flush();
  expect(f.packets.at(-1)).toMatchObject({ type: "preview", separateNotice: true, messages: [] });
  expect(f.chat.alert("one", "rea…", "completion", false)).toBe(true);
  await flush();
  expect(f.packets.at(-1)?.type).toBe("preview");
  expect(f.updates("preview").at(-1)?.separateNotice).toBeUndefined();
});

it("prepares the full accepted reply and its history without hovering or claiming the live thread", async () => {
  const f = await readyPanel();
  f.previewSource = "page";
  const text = `${"餐".repeat(99_998)}🌍`;

  f.nextPage.set(
    "a",
    snapshot(studio, {
      cursor: 13,
      messages: Array.from({ length: 12 }, (_, i) =>
        textMessage(i + 1, i === 11 ? text : "Earlier"),
      ),
      // A valid thread response can be larger than the speculative neighbor limit.
      padding: "x".repeat(2 * 1024 * 1024),
    }),
  );
  expect(f.chat.alert("one", "short", "completion", false)).toBe(true);
  await flush();
  expect(f.loads("a")).toHaveLength(1);
  expect(f.loads("b")).toHaveLength(0);
  const page = f.updates("preview").at(-1)!;
  expect(page).toMatchObject({
    type: "preview",
    botId: "a",
    canSend: false,
    displayedSeq: null,
    hasMore: false,
  });
  expect(page.messages).toHaveLength(12);
  expect(page.messages.at(-1)?.text).toBe(text);
  f.action({ ...studio, type: "send", nonce: "blocked", text: "no" });
  f.action({ ...studio, type: "read", displayedSeq: 12 });
  f.action({ ...studio, type: "older" });
  f.action({ type: "open", ...travel });
  expect(f.reveal).not.toHaveBeenCalled();
  f.action({ type: "open", ...studio });
  expect(f.reveal).toHaveBeenCalledWith("a");
  await flush();
  expect(f.requests.filter((r) => r.path.startsWith("threads/")).map((r) => r.path)).toEqual([
    "threads/get",
  ]);
  f.action({ type: "select", ...studio });
  await flush();
  expect(f.loads("a")).toHaveLength(2);
  expect(f.updates("thread")[0]).toMatchObject({
    botId: "a",
    displayedSeq: 4,
  });
});

it("shares an unfinished notification read with the first selection and only authorizes the latest image", async () => {
  const f = await readyPanel();
  f.previewSource = "page";
  f.nextPage.set("a", withPictures());
  expect(f.chat.alert("one", "Photo", "completion", false)).toBe(true);
  await flush();
  f.photo.mockResolvedValueOnce(uploaded());
  f.action(picture);
  await flush();
  expect(f.photo).not.toHaveBeenCalled();
  const latest = { ...picture, messageId: "n", artifactId: "other" };
  f.action(latest);
  await flush();
  expect(f.packets.at(-1)).toMatchObject({ type: "image", messageId: "n", data: icon });
  const release = f.hold("a");
  expect(f.chat.alert("one", "Next reply", "completion", false)).toBe(true);
  f.action(latest);
  await flush();
  expect(f.photo).toHaveBeenCalledOnce();
  expect(f.photo.mock.calls[0]![0].signal.aborted).toBe(true);
  f.action({ type: "select", ...studio });
  await flush();
  expect(f.loads("a")).toHaveLength(2);
  release();
  await flush();
  expect(f.updates("thread")).toMatchObject([{ botId: "a" }]);
  expect(f.calls("threads/subscribe")).toHaveLength(1);
});

it("invalidates an outstanding alert read only when its own conversation changes", async () => {
  const f = await readyPanel();
  f.previewSource = "page";
  const old = f.hold("a");
  expect(f.chat.alert("one", "short", "completion", false)).toBe(true);
  await flush();
  await f.setBots([first, { ...second, preview: "Elsewhere" }]);
  expect(f.loads("a")).toHaveLength(1);
  const stamp = { ...first, updatedAt: "2026-12-27T00:10:00Z" };
  await f.setBots([stamp, second]);
  expect(f.loads("a")[0]?.signal.aborted).toBe(true);
  old(withPictures());
  await flush();
  expect(f.updates("preview")).toMatchObject([{ messages: [{ text: "ready" }] }]);
});

it.each(["close", "rotate", "logout"])("drops a delayed alert read after %s", async (action) => {
  const f = await readyPanel();
  f.previewSource = "page";
  const late = f.hold("a");
  expect(f.chat.alert("one", "refreshed", "completion", false)).toBe(true);
  await flush();
  const request = f.loads("a")[0]!;
  expect(request.signal.aborted).toBe(false);
  if (action === "close") f.action({ type: "close" });
  if (action === "rotate") await f.setBots([{ ...first, threadId: "rotated" }, second]);
  if (action === "logout") f.chat.dispose();
  await flush();
  expect(request.signal.aborted).toBe(true);
  if (action === "rotate") await f.setBots([first, second]);
  late(withPictures());
  await flush();
  expect(f.updates("preview")).toHaveLength(0);
  expect(f.failed).not.toHaveBeenCalled();
});
