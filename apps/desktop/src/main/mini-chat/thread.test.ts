import type { ProductEvent, ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { expect, it, vi } from "vitest";
import { createMiniRpc } from "./rpc.js";
import type { MiniRpc } from "./thread.js";
import { followMiniChat, miniChatPages } from "./thread.js";

const target = {
  session: "mini",
  spaceId: "space",
  userId: "me",
  botId: "a",
  threadId: "thread-a",
};
const message = (seq: number, text = "hello"): ThreadMessage => ({
  id: `m${seq}`,
  threadId: target.threadId,
  seq,
  role: "bot",
  blocks: [{ kind: "text", text }],
  createdAt: "2026-01-01T00:00:00Z",
});
function snapshot(overrides: Partial<ThreadSnapshot> = {}): ThreadSnapshot {
  return {
    botId: target.botId,
    threadId: target.threadId,
    spaceId: target.spaceId,
    messages: [message(5)],
    cursor: 6,
    olderCursor: 5,
    run: null,
    ...overrides,
  };
}

function watch(
  initial: ThreadSnapshot | Promise<ThreadSnapshot>,
  options: {
    streamReplies?: boolean;
    event?: Partial<ProductEvent>;
    refresh?: MiniRpc["get"];
    older?: MiniRpc["messages"];
  } = {},
) {
  const publish = vi.fn<Parameters<typeof followMiniChat>[2]>();
  const report = vi.fn();
  let feed: AbortSignal | undefined;
  const subscribe = vi.fn(async (_: unknown, { signal }: { signal: AbortSignal }) => {
    feed = signal;
    return (async function* () {
      if (options.event)
        yield {
          id: "event",
          type: "thread.message.created",
          spaceId: target.spaceId,
          botId: target.botId,
          threadId: target.threadId,
          seq: 7,
          createdAt: "2026-01-01T00:00:01Z",
          payload: {
            seq: 7,
            messageId: "m7",
            role: "bot",
            blocks: [{ kind: "text", text: "live" }],
          },
          ...options.event,
        };
      if (!signal.aborted)
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    })();
  });
  const rpc = {
    get: options.refresh ?? (async () => initial),
    head: async () => ({ threadId: target.threadId, cursor: 6 }),
    subscribe,
    messages: options.older,
  } as unknown as MiniRpc;
  const chat = followMiniChat(
    rpc,
    target,
    publish,
    report,
    options.streamReplies ?? true,
    Promise.resolve(initial),
  );
  return {
    chat,
    publish,
    report,
    subscribe,
    get feed() {
      return feed;
    },
  };
}

it("keeps shared-chat authors distinct and hides trigger prompts, private tool activity and disabled streaming", async () => {
  const first = snapshot({
    messages: [
      { ...message(5), role: "user", author: { name: "Other", id: "member" } },
      {
        ...message(6),
        role: "user",
        blocks: [{ kind: "text", text: "trigger" }, { kind: "delivery" }],
      },
      {
        ...message(7),
        id: "progress:run",
        blocks: [
          { kind: "progress", text: "writing" },
          { kind: "progress", text: "tool", activity: true },
        ],
      },
    ],
  });
  const shown = watch(first);
  const hidden = watch(first, { streamReplies: false });
  try {
    await flush();
    expect(shown.chat.current?.messages).toEqual([
      { id: "m5", text: "Other: hello", outgoing: false },
      { id: "progress:run", text: "writing", outgoing: false },
    ]);
    expect(shown.chat.current?.displayedSeq).toBe(5);
    expect(hidden.chat.current?.messages.map((m) => m.id)).toEqual(["m5"]);
  } finally {
    shown.chat.close();
    hidden.chat.close();
  }
});

it("retains a bounded set of pictures in message order and omits hidden triggers", async () => {
  const images = Array.from({ length: 12 }, (_, i) => ({
    kind: "image" as const,
    mimeType: "image/png",
    artifactId: `picture-${i}`,
    name: "picture.png",
  }));
  const { chat } = watch(
    snapshot({
      messages: [
        { ...message(3), role: "user", blocks: [images[0]!, { kind: "delivery" }] },
        { ...message(4), blocks: [{ ...images[0]!, kind: "file", size: 80 }] },
        { ...message(5), blocks: [images[0]!, ...images] },
      ],
    }),
  );
  try {
    await flush();
    expect(chat.current?.messages).toEqual([
      { id: "m4", text: "", images: ["picture-0"], outgoing: false },
      {
        id: "m5",
        text: "",
        images: images.slice(0, 10).map((image) => image.artifactId),
        outgoing: false,
      },
    ]);
    expect(chat.current?.displayedSeq).toBe(5);
  } finally {
    chat.close();
  }
});

it("keeps full long text and provides the first omitted row as a link to the rest of the chat", async () => {
  const text = `${"雪".repeat(99_998)}🌍`;
  const { chat } = watch(
    snapshot({
      messages: Array.from({ length: 40 }, (_, i) => message(i, text)),
    }),
  );
  try {
    await flush();
    expect(Buffer.byteLength(JSON.stringify(chat.current))).toBeLessThan(1024 * 1024);
    expect(chat.current?.messages.at(-1)?.id).toBe("m39");
    expect(chat.current?.messages.at(-1)?.text).toBe(text);
    expect(chat.current?.messages[0]).toMatchObject({ id: "m36", overflow: true });
    expect(chat.current?.messages[1]?.text).toBe(text);
    expect(chat.current?.hasMore).toBe(false);
  } finally {
    chat.close();
  }
});

it("never acknowledges an unrepresentable latest reply as displayed", async () => {
  const { chat } = watch(snapshot({ messages: [message(4), message(5, "雪".repeat(400_000))] }));
  try {
    await flush();
    expect(chat.current?.messages.at(-1)).toMatchObject({ id: "m5", overflow: true });
    expect(chat.current?.displayedSeq).toBeNull();
    expect(chat.current?.hasMore).toBe(false);
  } finally {
    chat.close();
  }
});

it("keeps channel attribution and full visible question and streaming text without protected detail", async () => {
  const text = `${"a".repeat(99_998)}🌍`;
  const { chat } = watch(
    snapshot({
      messages: [
        {
          ...message(2),
          role: "user",
          blocks: [
            {
              kind: "channel_message",
              provider: "chat",
              fromAddress: "address",
              fromLabel: "Studio",
              channelId: "channel",
              text,
            },
            { kind: "text", text: "caption" },
          ],
        },
        { ...message(3), blocks: [{ kind: "ask", text, detail: "context" }] },
        {
          ...message(4),
          blocks: [{ kind: "ask", text: "protected", input: "secret", answer: "never" }],
        },
        { ...message(5), id: "progress:run", blocks: [{ kind: "progress", text }] },
      ],
    }),
  );
  try {
    await flush();
    const messages = chat.current!.messages;
    expect(messages[0]?.text).toBe(`Studio: ${text}\ncaption`);
    expect(messages[0]?.outgoing).toBe(false);
    expect(messages[1]?.text).toBe(text);
    expect(messages[2]?.text).not.toMatch(/protected|never/);
    expect(messages[3]?.text).toBe(text);
  } finally {
    chat.close();
  }
});

it("previews only the compact visible suffix of the expected direct thread", async () => {
  const publish = vi.fn<Parameters<typeof miniChatPages>[2]>();
  const bots = new Map(["a", "b", "c"].map((id) => [id, { id, threadId: `thread-${id}` }]));
  const text = `${"雪".repeat(2047)}🌍`;
  const messages: ThreadMessage[] = [
    ...Array.from({ length: 10 }, (_, i) => message(i, text)),
    {
      ...message(10),
      role: "user",
      blocks: [{ kind: "text", text: "trigger" }, { kind: "delivery" }],
    },
    { ...message(11), id: "progress:run", blocks: [{ kind: "progress", text: "partial" }] },
  ];
  const pages = miniChatPages(
    {
      async get({ botId }) {
        if (botId === "a") return snapshot({ messages });
        return snapshot({
          botId,
          threadId: `thread-${botId}`,
          messages: botId === "c" ? [message(1, "wrong thread")] : [],
        });
      },
    },
    { ...target, streamReplies: false },
    publish,
  );
  try {
    await pages.select(bots.get("b")!, bots);
    await flush();
    expect(publish).toHaveBeenCalledOnce();
    const [page] = publish.mock.calls[0]!;
    if (page.type !== "preview") throw new Error("Expected the adjacent transcript");
    expect(page.botId).toBe("a");
    expect(page.messages.map((m) => m.id)).toEqual([
      "m2",
      "m3",
      "m4",
      "m5",
      "m6",
      "m7",
      "m8",
      "m9",
    ]);
    expect(page.messages.at(-1)?.text).toBe(text);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(64 * 1024);
  } finally {
    pages.close();
  }
});

it("cancels a stalled alert response body and opens with one fresh read on immediate selection", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  const stalled = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"json":'));
      },
      cancel,
    }),
    { headers: { "content-type": "application/json" } },
  );
  const request = vi
    .fn<Parameters<typeof createMiniRpc>[1]>()
    .mockResolvedValueOnce(stalled)
    .mockResolvedValueOnce(Response.json({ json: snapshot() }));
  const rpc = createMiniRpc("https://chat.example.test", request);
  const publish = vi.fn();
  const pages = miniChatPages(rpc.threads, { ...target, streamReplies: true }, publish);
  const bot = { id: target.botId, threadId: target.threadId };
  try {
    pages.preview(bot);
    const open = pages.select(bot, new Map([[bot.id, bot]]));
    await vi.advanceTimersByTimeAsync(4999);
    expect(request).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(cancel).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]![1].signal?.aborted).toBe(true);
    expect(request.mock.calls[1]![1].signal?.aborted).toBe(false);
    await expect(open).resolves.toMatchObject({ threadId: target.threadId });
    expect(publish).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    pages.close();
    vi.useRealTimers();
  }
});

it("times out even when the transport ignores abort, shows retry once, then recovers through the stream", async () => {
  vi.useFakeTimers();
  const stalled = deferred<ThreadSnapshot>();
  const reads: AbortSignal[] = [];
  const get: MiniRpc["get"] = async (_input, options) => {
    reads.push(options!.signal!);
    return reads.length < 3 ? stalled.promise : snapshot();
  };
  const pages = miniChatPages({ get }, { ...target, streamReplies: true }, vi.fn());
  const bot = { id: target.botId, threadId: target.threadId };
  pages.preview(bot);
  const run = watch(pages.select(bot, new Map([[bot.id, bot]])), { refresh: get });
  try {
    await vi.advanceTimersByTimeAsync(5000);
    expect(reads).toHaveLength(2);
    expect(run.report).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(reads.every((signal) => signal.aborted)).toBe(true);
    expect(run.report).toHaveBeenCalledOnce();
    expect(run.chat.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    expect(reads).toHaveLength(3);
    expect(run.chat.current?.messages.at(-1)?.text).toBe("hello");
    stalled.resolve(snapshot({ messages: [message(99, "too late")] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(run.chat.current?.messages.at(-1)?.text).toBe("hello");
    expect(run.report).toHaveBeenCalledOnce();
    expect(run.feed?.aborted).toBe(false);
  } finally {
    run.chat.close();
    pages.close();
    vi.useRealTimers();
  }
  expect(run.chat.signal.aborted).toBe(true);
});

it("accepts new empty chats, but sends waiting cards to the full app", async () => {
  const empty = watch(snapshot({ messages: [], cursor: -1, olderCursor: null }));
  const waiting = watch(
    snapshot({ run: { status: "waiting_takeover" } as NonNullable<ThreadSnapshot["run"]> }),
  );
  try {
    await flush();
    expect(empty.chat.current).toMatchObject({
      threadId: target.threadId,
      canSend: true,
      messages: [],
      displayedSeq: null,
    });
    expect(waiting.chat.current?.canSend).toBe(false);
  } finally {
    empty.chat.close();
    waiting.chat.close();
  }
});

it("prepends older history without dropping live messages and stops the feed when closed", async () => {
  const run = watch(snapshot(), {
    event: {},
    older: async () => ({ threadId: target.threadId, messages: [message(4)], olderCursor: null }),
  });
  try {
    await flush();
    await run.chat.older();
    expect(run.chat.current).toMatchObject({
      messages: [{ id: "m4" }, { id: "m5" }, { id: "m7", text: "live" }],
      hasMore: false,
      displayedSeq: 7,
    });
  } finally {
    run.chat.close();
  }
  expect(run.feed?.aborted).toBe(true);
  expect(run.chat.current).toBeUndefined();
});

it("keeps live replies on a temporary refresh failure but closes when the server revokes access", async () => {
  for (const status of [503, 403]) {
    const refresh = vi.fn(async () => {
      throw Object.assign(new Error("Cannot refresh"), { status });
    });
    const run = watch(snapshot(), { refresh, event: { type: "run.completed", payload: {} } });
    try {
      await flush();
      expect(refresh).toHaveBeenCalledOnce();
      expect(run.feed?.aborted).toBe(status === 403);
      if (status === 403) {
        expect(run.report).toHaveBeenCalledOnce();
        expect(run.chat.current).toBeUndefined();
      } else {
        expect(run.report).not.toHaveBeenCalled();
        expect(run.chat.current?.messages[0]?.text).toBe("hello");
      }
    } finally {
      run.chat.close();
    }
  }
});

it("does not publish a late first page or start its subscription after close", async () => {
  const pending = deferred<ThreadSnapshot>();
  const run = watch(pending.promise);
  run.chat.close();
  pending.resolve(snapshot());
  await flush();
  expect(run.publish).not.toHaveBeenCalled();
  expect(run.subscribe).not.toHaveBeenCalled();
  expect(run.report).not.toHaveBeenCalled();
});

it("invalidates a stale send target on any mismatched snapshot, event or older page", async () => {
  const wrongScope = watch(snapshot({ spaceId: "elsewhere" }));
  const moved = watch(snapshot(), { event: { threadId: "new-thread" } });
  const stale = watch(snapshot(), {
    older: async () => ({ threadId: "stale", messages: [], olderCursor: null }),
  });
  await flush();
  await stale.chat.older();
  expect(wrongScope.publish).not.toHaveBeenCalled();
  expect(moved.publish).toHaveBeenCalledOnce();
  for (const run of [wrongScope, moved, stale]) {
    expect(run.report).toHaveBeenCalledOnce();
    expect(run.chat.current).toBeUndefined();
  }
});
