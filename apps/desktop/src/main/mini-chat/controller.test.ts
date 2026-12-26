import { deferred, flush } from "@rakazo/core/test-async";
import { expect, it, vi } from "vitest";
import { createMiniChat } from "./controller.js";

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
const anchor = { x: 45, y: -820, width: 24, height: 30 };

function fixture(spaceId = "design") {
  let bots = [first, second, { ...first, id: "not-here", spaceId: "other" }];
  let receive!: (value: unknown) => void;
  let crash!: () => void;
  const stop = vi.fn();
  const failed = vi.fn();
  const reveal = vi.fn();
  const coverTray = vi.fn();
  const photo = vi.fn<(request: Request) => Promise<Response>>();
  const packets: Record<string, unknown>[] = [];
  const requests: { path: string; headers: Headers; input: unknown; signal: AbortSignal }[] = [];
  const pages = new Map<string, Promise<Response | undefined>>();
  const history = vi.fn<() => Response>();
  const head = vi.fn<(botId: string) => Promise<string>>(
    async (id) => bots.find((b) => b.id === id)!.threadId,
  );
  let standalone = false;
  let previews = true;
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const sent = deferred();
  const chat = createMiniChat({
    origin: "https://chat.example.test",
    spaceId,
    anchor: () => anchor,
    changed: () => {},
    failed,
    reveal,
    standalone: () => standalone,
    previews: () => previews,
    coverTray,
    start(input, fail) {
      receive = input;
      crash = fail;
      return {
        write(packet) {
          packets.push({ ...packet });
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
              streams.set(path, c);
              request.signal.addEventListener("abort", () => c.error(request.signal.reason), {
                once: true,
              });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      const reply = (json: unknown) => Response.json({ json });
      if (path === "me") return reply({ userId: "viewer", spaceId: "design" });
      if (path === "bots/list") return reply(bots);
      if (path === "threads/head") return reply({ threadId: await head(input.botId), cursor: 4 });
      if (path === "threads/messages") return history();
      if (path === "threads/get") {
        const bot = bots.find((b) => b.id === input.botId)!;
        const held = pages.get(bot.id);
        if (held) {
          pages.delete(bot.id);
          const result = await held;
          if (result) return result;
        }
        return reply({
          botId: bot.id,
          spaceId: "design",
          threadId: bot.threadId,
          cursor: 4,
          olderCursor: null,
          run: null,
          messages: [
            {
              id: "m",
              seq: 4,
              threadId: bot.threadId,
              role: "bot",
              blocks: [{ kind: "text", text: "ready" }],
            },
          ],
        });
      }
      if (path === "threads/send") await sent.promise;
      return reply({ ok: true });
    },
  });
  return {
    chat,
    packets,
    requests,
    hold(botId: string) {
      const gate = deferred<Response | undefined>();
      pages.set(botId, gate.promise);
      return gate.resolve;
    },
    loads(botId: string) {
      return requests.filter(
        (r) => r.path === "threads/get" && (r.input as { botId: string }).botId === botId,
      );
    },
    stop,
    failed,
    reveal,
    photo,
    history,
    head,
    sent,
    ready: () => receive({ type: "ready" }),
    coverTray,
    crash: () => crash(),
    action: (data: object) => receive({ session: packets[0]?.session, ...data }),
    frame(data: object) {
      streams
        .get("notifications/subscribe")!
        .enqueue(
          new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ json: data })}\n\n`),
        );
    },
    setBots(next: typeof bots) {
      bots = next;
      this.frame({ type: "roster" });
    },
    releasePage() {
      standalone = true;
    },
    setPreviews(value: boolean) {
      previews = value;
    },
  };
}

it("returns the status image to Electron if a panel vanishes during the avatar flight", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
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
  } finally {
    f.chat.dispose();
  }
});

it("uses the signed-in Space without a web client and pins reads and sends to the selected thread", async () => {
  const f = fixture();
  try {
    await flush();
    expect(f.chat.toggle()).toBe(false);
    f.ready();
    expect(f.packets[0]).toMatchObject({
      type: "roster",
      bots: [
        { id: "a", icon: expect.stringMatching(/^data:image\/svg\+xml;base64,/) },
        { id: "b" },
      ],
    });
    expect(JSON.stringify(f.packets)).not.toContain("viewer");
    expect(f.chat.toggle()).toBe(true);
    f.action({ type: "select", botId: "a", threadId: "one" });
    await flush();
    expect(f.packets.find((p) => p.type === "thread")).toMatchObject({
      type: "thread",
      threadId: "one",
      messages: [{ text: "ready" }],
    });
    const target = { botId: "a", threadId: "one" };
    f.action({ ...target, type: "read", displayedSeq: 5 });
    f.action({ ...target, type: "read", displayedSeq: 4 });
    const send = { ...target, type: "send", nonce: "n", text: "Hello" };
    f.action({ ...send, session: "expired" });
    f.action({ ...send, threadId: "another" });
    f.action(send);
    await flush();
    expect(f.requests.filter((r) => r.path === "threads/markRead").map((r) => r.input)).toEqual([
      { botId: "a", displayedSeq: 4 },
    ]);
    expect(f.requests.filter((r) => r.path === "threads/send").map((r) => r.input)).toEqual([
      { botId: "a", expectedThreadId: "one", clientNonce: "n", text: "Hello" },
    ]);
    for (const req of f.requests) {
      expect(req.headers.get("x-rakazo-space-id")).toBe("design");
      expect(req.headers.get("x-rakazo-expected-user-id")).toBe(
        req.path === "me" ? null : "viewer",
      );
    }
    f.sent.resolve();
    await flush();
    expect(f.packets.at(-1)).toMatchObject({ type: "sent", nonce: "n" });
    f.action({ type: "open", botId: "a", threadId: "one" });
    expect(f.reveal).toHaveBeenCalledWith("a");
    f.action({ type: "close" });
    expect(f.requests.find((r) => r.path === "threads/subscribe")?.signal.aborted).toBe(true);
  } finally {
    f.chat.dispose();
  }
});

it("warms only adjacent chats and never treats a finished preview as a live send or read target", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
    f.setBots([
      { ...first, preview: "A **short**\npreview" },
      { ...second, preview: second.threadId },
      ...["c", "d", "e"].map((id) => ({ ...first, id, threadId: id })),
    ]);
    await flush();
    const bots = f.packets.at(-1)!.bots as { preview?: string }[];
    expect(bots[0]?.preview).toBe("A short preview");
    expect(bots[1]?.preview).toBeUndefined();
    expect(f.loads("b")).toHaveLength(0);
    f.action({ type: "select", botId: "c", threadId: "c" });
    await flush();
    expect(f.loads("a")).toHaveLength(0);
    expect(f.loads("e")).toHaveLength(0);
    expect(f.packets.filter((p) => p.type === "preview")).toMatchObject([
      { botId: "b", threadId: "two", canSend: false, hasMore: false, displayedSeq: 0 },
      { botId: "d" },
    ]);
    expect(f.requests.filter((r) => r.path === "threads/subscribe")).toMatchObject([
      { input: { botId: "c" } },
    ]);
    const release = f.hold("b");
    f.action({ type: "select", botId: "b", threadId: "two" });
    const target = { botId: "b", threadId: "two" };
    f.action({ ...target, type: "read", displayedSeq: 4 });
    f.action({ ...target, type: "send", nonce: "n", text: "early" });
    await flush();
    expect(f.loads("b")).toHaveLength(2);
    expect(f.requests.some((r) => r.path === "threads/markRead" || r.path === "threads/send")).toBe(
      false,
    );
    release(undefined);
    await flush();
    expect(f.packets.filter((p) => p.type === "thread").at(-1)).toMatchObject({
      ...target,
      canSend: true,
    });
  } finally {
    f.chat.dispose();
  }
});

it("shares unfinished page reads across rapid reversals and subscribes only to the final choice", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
    const releaseA = f.hold("a");
    const releaseB = f.hold("b");
    f.action({ type: "select", botId: "a", threadId: "one" });
    await flush();
    for (const botId of ["b", "a", "b"])
      f.action({ type: "select", botId, threadId: botId === "a" ? "one" : "two" });
    releaseA(undefined);
    releaseB(undefined);
    await flush();
    expect(f.loads("a")).toHaveLength(1);
    expect(f.loads("b")).toHaveLength(1);
    expect(f.packets.filter((p) => p.type === "thread")).toMatchObject([{ botId: "b" }]);
    expect(f.packets.filter((p) => p.type === "preview")).toMatchObject([{ botId: "a" }]);
    expect(f.requests.filter((r) => r.path === "threads/subscribe")).toMatchObject([
      { input: { botId: "b" } },
    ]);
  } finally {
    f.chat.dispose();
  }
});

it("cancels stale neighbors on thread rotation and panel close even when transport finishes late", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
    const releaseOld = f.hold("b");
    f.action({ type: "select", botId: "a", threadId: "one" });
    await flush();
    const releaseNew = f.hold("b");
    f.setBots([first, { ...second, threadId: "rotated" }]);
    await flush();
    expect(f.loads("b")[0]?.signal.aborted).toBe(true);
    releaseOld(undefined);
    await flush();
    f.action({ type: "close" });
    expect(f.loads("b")[1]?.signal.aborted).toBe(true);
    releaseNew(undefined);
    await flush();
    expect(f.packets.some((p) => p.type === "preview" || p.type === "error")).toBe(false);
  } finally {
    f.chat.dispose();
  }
});

it("uses a regular live read if a promoted preview hits its smaller response budget", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
    const release = f.hold("b");
    f.action({ type: "select", botId: "a", threadId: "one" });
    await flush();
    f.action({ type: "select", botId: "b", threadId: "two" });
    release(Response.json({}, { headers: { "content-length": "3000000" } }));
    await flush();
    expect(f.loads("b")).toHaveLength(2);
    expect(f.packets.at(-1)).toMatchObject({ type: "thread", botId: "b", canSend: true });
    expect(f.requests.some((r) => r.path === "threads/head")).toBe(false);
  } finally {
    f.chat.dispose();
  }
});

it("does not retry a refused preview even when it became active during the request", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
    const release = f.hold("b");
    f.action({ type: "select", botId: "a", threadId: "one" });
    await flush();
    f.action({ type: "select", botId: "b", threadId: "two" });
    release(Response.json({}, { status: 403, headers: { "content-length": "3000000" } }));
    await flush();
    expect(f.loads("b")).toHaveLength(1);
    expect(f.packets.at(-1)).toMatchObject({ type: "error", botId: "b" });
    expect(f.requests.some((r) => r.path === "threads/head")).toBe(false);
  } finally {
    f.chat.dispose();
  }
});

const webp = "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAUAmJaQAA3AA/vz0AAA=";
const icon = `data:image/webp;base64,${webp}`;
const file = `/api/v1/bot-avatars/design/a/${"a".repeat(32)}`;
const uploaded = () =>
  new Response(Buffer.from(webp, "base64"), { headers: { "content-type": "image/webp" } });

function withPictures() {
  const photo = { kind: "image", artifactId: "photo", name: "sample.webp", mimeType: "image/webp" };
  return Response.json({
    json: {
      botId: "a",
      threadId: "one",
      spaceId: "design",
      cursor: 5,
      olderCursor: null,
      run: null,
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
    },
  });
}

const picture = { type: "image", botId: "a", threadId: "one", messageId: "m", artifactId: "photo" };

it("loads only requested pictures from the visible live message using the signed-in Space", async () => {
  const f = fixture();
  const pending = deferred<Response>();
  try {
    await flush();
    f.ready();
    f.hold("a")(withPictures());
    f.action({ type: "select", botId: "b", threadId: "two" });
    await flush();
    f.action(picture);
    f.hold("a")(withPictures());
    f.action({ type: "select", botId: "a", threadId: "one" });
    f.action(picture);
    await flush();
    expect(f.packets.find((p) => p.type === "thread" && p.botId === "a")).toMatchObject({
      messages: [
        { text: "", images: ["photo"] },
        { text: "Caption", images: ["other"] },
      ],
    });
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
    const [request] = f.photo.mock.calls[0]!;
    expect(request.url).toBe("https://chat.example.test/api/artifacts/photo?botId=a");
    expect(request.credentials).toBe("include");
    expect(request.redirect).toBe("error");
    expect(request.headers.get("x-rakazo-space-id")).toBe("design");
    expect(request.headers.get("x-rakazo-expected-user-id")).toBe("viewer");
    pending.resolve(uploaded());
    await flush();
    expect(f.packets.filter((p) => p.type === "image")).toEqual([
      { ...picture, session: f.packets[0]?.session, data: icon },
    ]);
    expect(f.requests.some((r) => r.path === "threads/markRead")).toBe(false);
  } finally {
    f.chat.dispose();
  }
});

it("returns a fallback for unusable pictures and cancels pending bytes on a bot switch", async () => {
  const f = fixture();
  const pending = deferred<Response>();
  try {
    await flush();
    f.ready();
    f.hold("a")(withPictures());
    f.action({ type: "select", botId: "a", threadId: "one" });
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
    const failures = f.packets.filter((p) => p.type === "image");
    expect(failures).toHaveLength(attempts.length);
    expect(failures.every((p) => p.data === undefined)).toBe(true);
    f.photo.mockReturnValue(pending.promise);
    f.action(picture);
    await flush();
    f.action({ type: "select", botId: "b", threadId: "two" });
    expect(f.photo.mock.calls.at(-1)![0].signal.aborted).toBe(true);
    pending.resolve(uploaded());
    await flush();
    expect(f.packets.filter((p) => p.type === "image")).toEqual(failures);
    expect(f.failed).not.toHaveBeenCalled();
  } finally {
    f.chat.dispose();
  }
});

it("shows inline photos immediately and fetches only the current bot's version once per scope", async () => {
  const f = fixture();
  const pending = deferred<Response>();
  try {
    await flush();
    f.ready();
    f.photo.mockReturnValue(pending.promise);
    const bots = [
      { ...first, color: file },
      { ...second, color: icon },
    ];
    f.setBots(bots);
    await flush();
    expect(f.packets.at(-1)).toMatchObject({
      bots: [
        { id: "a", threadId: "one", icon: expect.stringMatching(/^data:image\/svg\+xml;base64,/) },
        { id: "b", threadId: "two", icon, photo: true },
      ],
    });
    const [request] = f.photo.mock.calls[0]!;
    expect(request.url).toBe(`https://chat.example.test${file}`);
    expect(request.credentials).toBe("include");
    expect(request.redirect).toBe("error");
    expect(request.headers.get("x-rakazo-space-id")).toBe("design");
    expect(request.headers.get("x-rakazo-expected-user-id")).toBe("viewer");
    f.setBots(bots);
    await flush();
    pending.resolve(uploaded());
    await flush();
    expect(f.packets.at(-1)).toMatchObject({
      bots: [
        { icon, photo: true },
        { icon, photo: true },
      ],
    });
    f.setBots([{ ...bots[0]!, threadId: "rotated" }]);
    await flush();
    expect(f.packets.at(-1)).toMatchObject({ bots: [{ threadId: "rotated", icon, photo: true }] });
    expect(f.photo).toHaveBeenCalledOnce();
    expect(JSON.stringify(f.packets)).not.toContain("/api/v1/");
  } finally {
    f.chat.dispose();
  }
});

it("drops stale photo responses and never fetches arbitrary or mismatched references", async () => {
  const f = fixture();
  const pending = deferred<Response>();
  try {
    await flush();
    f.ready();
    f.photo.mockReturnValue(pending.promise);
    f.setBots([{ ...first, color: file }]);
    await flush();
    for (const color of [
      file.replace("/design/", "/other/"),
      file.replace("/a/", "/b/"),
      `https://other.example.test${file}`,
      `${file}?x`,
      `data:image/png;base64,${webp}`,
      "data:image/svg+xml;base64,PHN2Zy8+",
    ]) {
      f.setBots([{ ...first, color }]);
      await flush();
      expect(f.packets.at(-1)).toMatchObject({
        bots: [{ id: "a", icon: expect.stringMatching(/^data:image\/svg\+xml;base64,/) }],
      });
    }
    pending.resolve(uploaded());
    await flush();
    expect(f.photo).toHaveBeenCalledOnce();
    expect(JSON.stringify(f.packets)).not.toContain(webp);
    expect(f.chat.ready).toBe(true);
  } finally {
    f.chat.dispose();
  }
});

it("keeps the silhouette on a rejected file and aborts loads with the signed-in scope", async () => {
  const f = fixture();
  const pending = deferred<Response>();
  try {
    await flush();
    f.ready();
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
      f.setBots([{ ...first, color: file.slice(0, -32) + version.repeat(32) }]);
      await flush();
    }
    expect(f.photo).toHaveBeenCalledTimes(4);
    expect(f.failed).not.toHaveBeenCalled();
    expect(JSON.stringify(f.packets)).not.toContain(webp);
    expect(f.packets.at(-1)).toMatchObject({
      bots: [{ id: "a", icon: expect.stringMatching(/^data:image\/svg\+xml;base64,/) }],
    });
  } finally {
    f.chat.dispose();
    pending.resolve(uploaded());
  }
  expect(f.photo.mock.calls.at(-1)![0].signal.aborted).toBe(true);
});

it("keeps every bot selectable when photos exceed the roster byte budget", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
    const bytes = Buffer.alloc(140_000);
    bytes.write(webp, "base64");
    const color = `data:image/webp;base64,${bytes.toString("base64")}`;
    f.setBots(
      Array.from({ length: 24 }, (_, index) => ({
        ...first,
        id: `bot-${index}`,
        threadId: `thread-${index}`,
        color,
      })),
    );
    await flush();
    const packet = f.packets.at(-1)!;
    expect(Buffer.byteLength(JSON.stringify(packet))).toBeLessThan(4 * 1024 * 1024);
    const bots = packet.bots as { id: string; photo?: boolean; icon?: string }[];
    expect(bots).toHaveLength(24);
    expect(bots[0]?.photo).toBe(true);
    expect(bots.at(-1)).toMatchObject({
      id: "bot-23",
      icon: expect.stringMatching(/^data:image\/svg\+xml;base64,/),
    });
  } finally {
    f.chat.dispose();
  }
});

it("leaves completion notices to the browser while the panel is showing a conversation", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
    f.action({ type: "select", botId: "a", threadId: "one" });
    await flush();
    expect(f.packets.at(-1)).toMatchObject({ type: "thread", threadId: "one" });
    expect(f.chat.alert("one:completion", "Review pending")).toBe(false);
    f.action({ type: "close" });
    expect(f.chat.alert("one:completion", "Review pending")).toBe(true);
  } finally {
    f.chat.dispose();
  }
});

it("preserves a non-message completion without inventing a transcript row", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
    expect(f.chat.alert("one:completion", "Review pending")).toBe(true);
    await flush();
    expect(f.packets.at(-1)).toMatchObject({
      type: "preview",
      separateNotice: true,
      messages: [{ text: "ready" }],
    });
    f.hold("a")(
      Response.json({
        json: {
          botId: "a",
          threadId: "one",
          spaceId: "design",
          cursor: 0,
          olderCursor: null,
          run: null,
          messages: [],
        },
      }),
    );
    expect(f.chat.alert("one:completion", "Review pending")).toBe(true);
    await flush();
    expect(f.packets.at(-1)).toMatchObject({ type: "preview", separateNotice: true, messages: [] });
    expect(f.chat.alert("one:completion", "rea…")).toBe(true);
    await flush();
    expect(f.packets.at(-1)?.type).toBe("preview");
    expect(f.packets.at(-1)?.separateNotice).toBeUndefined();
  } finally {
    f.chat.dispose();
  }
});

it("prepares the full accepted reply and its history without hovering or claiming the live thread", async () => {
  const f = fixture();
  const text = `${"餐".repeat(99_998)}🌍`;
  try {
    await flush();
    f.ready();
    f.hold("a")(
      Response.json({
        json: {
          botId: "a",
          threadId: "one",
          spaceId: "design",
          cursor: 13,
          olderCursor: null,
          run: null,
          messages: Array.from({ length: 12 }, (_, i) => ({
            id: `msg${i}`,
            seq: i + 1,
            threadId: "one",
            role: "bot",
            blocks: [{ kind: "text", text: i === 11 ? text : "Earlier" }],
          })),
          // A valid thread response can be larger than the speculative neighbor limit.
          padding: "x".repeat(2 * 1024 * 1024),
        },
      }),
    );
    expect(f.chat.alert("one:completion", "short")).toBe(true);
    await flush();
    expect(f.loads("a")).toHaveLength(1);
    expect(f.loads("b")).toHaveLength(0);
    const page = f.packets.at(-1)!;
    expect(page).toMatchObject({
      type: "preview",
      botId: "a",
      canSend: false,
      displayedSeq: 0,
      hasMore: false,
    });
    const messages = page.messages as { text: string }[];
    expect(messages).toHaveLength(12);
    expect(messages.at(-1)?.text).toBe(text);
    const target = { botId: "a", threadId: "one" };
    f.action({ ...target, type: "send", nonce: "blocked", text: "no" });
    f.action({ ...target, type: "read", displayedSeq: 12 });
    f.action({ ...target, type: "older" });
    f.action({ type: "open", botId: "b", threadId: "two" });
    expect(f.reveal).not.toHaveBeenCalled();
    f.action({ type: "open", botId: "a", threadId: "one" });
    expect(f.reveal).toHaveBeenCalledWith("a");
    await flush();
    expect(f.requests.filter((r) => r.path.startsWith("threads/")).map((r) => r.path)).toEqual([
      "threads/get",
    ]);
    f.action({ type: "select", botId: "a", threadId: "one" });
    await flush();
    expect(f.loads("a")).toHaveLength(2);
    expect(f.packets.find((p) => p.type === "thread")).toMatchObject({
      botId: "a",
      displayedSeq: 4,
    });
  } finally {
    f.chat.dispose();
  }
});

it("shares an unfinished notification read with the first selection and only authorizes the latest image", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
    f.hold("a")(withPictures());
    expect(f.chat.alert("one:completion", "Photo")).toBe(true);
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
    expect(f.chat.alert("one:completion", "Next reply")).toBe(true);
    f.action(latest);
    await flush();
    expect(f.photo).toHaveBeenCalledOnce();
    expect(f.photo.mock.calls[0]![0].signal.aborted).toBe(true);
    f.action({ type: "select", botId: "a", threadId: "one" });
    await flush();
    expect(f.loads("a")).toHaveLength(2);
    release(undefined);
    await flush();
    expect(f.packets.filter((p) => p.type === "thread")).toMatchObject([{ botId: "a" }]);
    expect(f.requests.filter((r) => r.path === "threads/subscribe")).toHaveLength(1);
  } finally {
    f.chat.dispose();
  }
});

it("invalidates only relevant alert reads and drops replacements on close, thread reset and logout", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
    const old = f.hold("a");
    f.chat.alert("one:completion", "short");
    await flush();
    f.setBots([first, { ...second, preview: "Elsewhere" }]);
    await flush();
    expect(f.loads("a")).toHaveLength(1);
    const stamp = { ...first, updatedAt: "2026-12-27T00:10:00Z" };
    f.setBots([stamp, second]);
    await flush();
    expect(f.loads("a")[0]?.signal.aborted).toBe(true);
    old(withPictures());
    await flush();
    expect(f.packets.filter((p) => p.type === "preview")).toMatchObject([
      { messages: [{ text: "ready" }] },
    ]);
    for (const action of ["close", "rotate", "logout"]) {
      const late = f.hold("a");
      f.chat.alert("one:completion", "refreshed");
      await flush();
      const request = f.loads("a").at(-1)!;
      expect(request.signal.aborted).toBe(false);
      if (action === "close") f.action({ type: "close" });
      if (action === "rotate") f.setBots([{ ...first, threadId: "rotated" }, second]);
      if (action === "logout") f.chat.dispose();
      await flush();
      expect(request.signal.aborted).toBe(true);
      late(withPictures());
      if (action === "rotate") f.setBots([first, second]);
      await flush();
    }
    expect(f.packets.filter((p) => p.type === "preview")).toHaveLength(1);
    expect(f.failed).not.toHaveBeenCalled();
  } finally {
    f.chat.dispose();
  }
});

it("does not adopt a replacement thread or accept stale select and open actions", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
    const previous = { botId: "a", threadId: "one" };
    f.action({ type: "select", ...previous });
    await flush();
    const feed = f.requests.find((r) => r.path === "threads/subscribe")!;
    const changed = { ...second, updatedAt: "2026-12-27T00:11:00Z" };
    f.setBots([first, changed]);
    await flush();
    expect(f.loads("b")).toHaveLength(2);
    expect(f.packets.filter((p) => p.type === "roster").at(-1)?.bots).toMatchObject([
      {},
      { updatedAt: changed.updatedAt },
    ]);
    f.setBots([{ ...first, threadId: "new" }, changed]);
    await flush();
    expect(feed.signal.aborted).toBe(true);
    f.action({ type: "select", ...previous });
    f.action({ type: "select", botId: "a" });
    f.action({ type: "open", ...previous });
    await flush();
    expect(f.loads("a")).toHaveLength(1);
    expect(f.reveal).not.toHaveBeenCalled();
  } finally {
    f.chat.dispose();
  }
});

it("skips stale read receipts after a server rotation or a switch during the head check", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
    const target = { botId: "a", threadId: "one" };
    f.action({ type: "select", ...target });
    await flush();
    f.head.mockResolvedValueOnce("replacement");
    f.action({ type: "read", ...target, displayedSeq: 4 });
    await flush();
    const late = deferred<string>();
    f.head.mockReturnValueOnce(late.promise);
    f.action({ type: "read", ...target, displayedSeq: 4 });
    await flush();
    f.action({ type: "select", botId: "b", threadId: "two" });
    late.resolve("one");
    await flush();
    expect(f.head).toHaveBeenCalledTimes(2);
    expect(f.requests.some((request) => request.path === "threads/markRead")).toBe(false);
  } finally {
    f.chat.dispose();
  }
});

it("only accepts sequence zero for an actual first live message", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
    const target = { botId: "a", threadId: "one" };
    for (const messages of [
      [],
      [
        {
          role: "bot",
          id: "start",
          threadId: "one",
          seq: 0,
          blocks: [{ kind: "text", text: "hello" }],
        },
      ],
    ]) {
      f.hold("a")(
        Response.json({
          json: { ...target, spaceId: "design", cursor: 0, olderCursor: null, run: null, messages },
        }),
      );
      f.action({ type: "select", ...target });
      await flush();
      expect(f.packets.filter((p) => p.type === "thread").at(-1)?.displayedSeq).toBe(
        messages.length ? 0 : null,
      );
      f.action({ type: "read", ...target, displayedSeq: 0 });
      await flush();
      expect(f.requests.filter((r) => r.path === "threads/markRead")).toHaveLength(messages.length);
    }
  } finally {
    f.chat.dispose();
  }
});

it("distinguishes a retryable pagination error from loss of access to the chat", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
    const target = { botId: "a", threadId: "one" };
    const message = {
      role: "bot",
      id: "m",
      threadId: "one",
      seq: 5,
      blocks: [{ kind: "text", text: "latest" }],
    };
    f.hold("a")(
      Response.json({
        json: {
          ...target,
          spaceId: "design",
          cursor: 5,
          olderCursor: 5,
          run: null,
          messages: [message],
        },
      }),
    );
    f.action({ type: "select", ...target });
    await flush();
    const feed = f.requests.find((r) => r.path === "threads/subscribe")!;
    f.history
      .mockReturnValueOnce(new Response(null, { status: 503 }))
      .mockReturnValueOnce(
        Response.json({
          json: { threadId: "one", olderCursor: 4, messages: [{ ...message, id: "old", seq: 4 }] },
        }),
      )
      .mockReturnValueOnce(new Response(null, { status: 403 }));
    const older = { type: "older", ...target };
    f.action(older);
    await flush();
    expect(f.packets.at(-1)).toMatchObject({ type: "error", older: true });
    expect(feed.signal.aborted).toBe(false);
    f.action(older);
    await flush();
    expect(f.packets.at(-1)).toMatchObject({
      type: "thread",
      messages: [{ id: "old" }, { id: "m" }],
    });
    f.action(older);
    await flush();
    expect(f.packets.at(-1)?.older).toBeUndefined();
    expect(feed.signal.aborted).toBe(true);
  } finally {
    f.chat.dispose();
  }
});

it("can turn previews off without losing ordinary notifications or manual chat", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
    f.setPreviews(false);
    expect(f.chat.alert("one", "Hello", "Studio")).toBe(false);
    expect(f.chat.alert("one:completion", "Finished")).toBe(false);
    f.releasePage();
    const alert = {
      kind: "completion",
      spaceId: "design",
      botId: "a",
      threadId: "one",
      body: "Finished",
    };
    f.frame({ type: "alert", alert });
    await flush();
    expect(f.loads("a")).toHaveLength(0);
    expect(f.packets.some((packet) => packet.type === "alert")).toBe(false);
    expect(f.chat.toggle()).toBe(true);
    f.action({ type: "close" });
    f.setPreviews(true);
    f.frame({ type: "alert", alert });
    await flush();
    expect(f.packets.filter((packet) => packet.type === "alert")).toHaveLength(1);
  } finally {
    f.chat.dispose();
  }
});

it("avoids duplicate previews and uses server alerts when macOS releases the hidden page", async () => {
  const f = fixture();
  try {
    await flush();
    f.ready();
    const alert = {
      kind: "completion",
      spaceId: "design",
      botId: "a",
      threadId: "one",
      body: "Finished",
    };
    f.frame({ type: "alert", alert });
    await flush();
    expect(f.packets).toHaveLength(1);
    expect(f.chat.alert("unknown:completion", "Finished")).toBe(false);
    expect(f.chat.alert("one:help", "Check")).toBe(false);
    expect(f.chat.alert("one", "Failed.", "Studio failed")).toBe(false);
    expect(f.chat.alert("one", "Stopped.", "Studio stopped")).toBe(false);
    expect(f.chat.alert("one:completion", "Finished")).toBe(true);
    expect(f.chat.alert("two", "Important", "Travel")).toBe(false);
    f.action({ type: "close" });
    f.releasePage();
    for (const change of [
      { kind: "help" },
      { spaceId: "another" },
      { groupId: "crew" },
      { threadId: "old" },
      {},
    ])
      f.frame({ type: "alert", alert: { ...alert, ...change } });
    await flush();
    expect(f.packets.filter((p) => p.type === "alert")).toHaveLength(2);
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
    expect(f.chat.alert("one", "Fallback")).toBe(false);
  } finally {
    f.chat.dispose();
  }
});

it("keeps order stable on roster changes and drops stale replies when the account changes", async () => {
  const f = fixture();
  await flush();
  f.ready();
  f.setBots([second, { ...first, unread: false }]);
  await flush();
  expect(f.packets.at(-1)).toMatchObject({ bots: [{ id: "a", unread: false }, { id: "b" }] });
  f.action({ type: "select", botId: "b", threadId: "two" });
  await flush();
  f.action({ type: "send", threadId: "two", botId: "b", text: "held", nonce: "old" });
  await flush();
  f.chat.dispose();
  f.sent.resolve();
  f.action({ type: "open", botId: "b", threadId: "two" });
  await flush();
  expect(f.packets.some((p) => p.type === "sent")).toBe(false);
  expect(f.reveal).not.toHaveBeenCalled();
  for (const req of f.requests.filter(
    (r) => r.path.endsWith("/subscribe") || r.path === "threads/send",
  ))
    expect(req.signal.aborted).toBe(true);
});

it("refuses a different Space returned by an older server before requesting any chats", async () => {
  const f = fixture("other");
  await flush();
  expect(f.requests.map((r) => r.path)).toEqual(["me"]);
  expect(f.failed).toHaveBeenCalledOnce();
  expect(f.chat.ready).toBe(false);
  f.chat.dispose();
});
