import { streamToEventIterator } from "@orpc/client";
import type { ProductEvent, ThreadMessage, ThreadSnapshot } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { expect, it, vi } from "vitest";
import { createMiniRpc } from "./rpc.js";
import type { MiniRpc } from "./thread.js";
import { followMiniChat, miniChatPages } from "./thread.js";
import { miniTranscript } from "./transcript.js";

const target = {
  session: "mini",
  spaceId: "space",
  userId: "me",
  streamReplies: true,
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
    events?: Partial<ProductEvent>[];
    streamReplies?: boolean;
    refresh?: MiniRpc["get"];
    older?: MiniRpc["messages"];
  } = {},
) {
  const publish = vi.fn<Parameters<typeof followMiniChat>[2]>();
  const report = vi.fn();
  let feed: AbortSignal | undefined;
  const subscribe = vi.fn<MiniRpc["subscribe"]>(async (_, request) => {
    feed = request?.signal;
    return streamToEventIterator(
      new ReadableStream<ProductEvent>({
        start(controller) {
          for (const event of options.events ?? [])
            controller.enqueue({
              id: "event",
              type: "thread.message.created",
              spaceId: target.spaceId,
              botId: target.botId,
              threadId: target.threadId,
              seq: 7,
              createdAt: "2026-01-01T00:00:01Z",
              payload: {
                seq: 6,
                messageId: "m6",
                role: "user",
                blocks: [{ kind: "text", text: "live" }],
              },
              ...event,
            });
        },
      }),
    );
  });
  const rpc: MiniRpc = {
    get: options.refresh ?? (async () => initial),
    head: async () => ({ threadId: target.threadId, cursor: 6 }),
    subscribe,
    messages:
      options.older ??
      (async () => {
        throw new Error("Unexpected history request");
      }),
  };
  const scope = { ...target, streamReplies: options.streamReplies ?? target.streamReplies };
  const chat = followMiniChat(
    rpc,
    { scope, botId: target.botId, threadId: target.threadId },
    publish,
    report,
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

it("keeps shared-chat authors distinct and hides trigger prompts, private tool activity and disabled streaming", () => {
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
  const shown = miniTranscript(first, target);
  const hidden = miniTranscript(first, { ...target, streamReplies: false });
  expect(shown.messages).toEqual([
    { id: "m5", text: "Other: hello", outgoing: false },
    { id: "progress:run", text: "writing", outgoing: false },
  ]);
  expect(shown.displayedSeq).toBe(5);
  expect(hidden.messages.map((m) => m.id)).toEqual(["m5"]);
});

it("identifies only the viewer's saved echoes when multiple messages have identical text", () => {
  const page = miniTranscript(
    snapshot({
      messages: [
        { ...message(0), role: "user" },
        { ...message(1), role: "user", author: { name: "Me", id: target.userId } },
        { ...message(2), role: "user", author: { name: "Other", id: "member" } },
        message(3),
        { ...message(4), role: "user", id: "pending:retry" },
      ],
    }),
    target,
  );
  expect(page.messages.map((row) => row.seq)).toEqual([0, 1, undefined, undefined, undefined]);
});

it("bounds inline pictures, keeps file names and omits hidden triggers", () => {
  const images = Array.from({ length: 12 }, (_, i) => ({
    kind: "image" as const,
    mimeType: "image/png",
    artifactId: `picture-${i}`,
    name: "picture.png",
  }));
  const page = miniTranscript(
    snapshot({
      messages: [
        { ...message(3), role: "user", blocks: [images[0]!, { kind: "delivery" }] },
        { ...message(4), blocks: [{ ...images[0]!, kind: "file", size: 80 }] },
        { ...message(5), blocks: [images[0]!, ...images] },
        {
          ...message(6),
          blocks: [
            {
              kind: "file",
              artifactId: "document",
              mimeType: "text/plain",
              name: "notes.txt",
              size: 80,
            },
          ],
        },
      ],
    }),
    target,
  );
  expect(page.messages).toEqual([
    { id: "m4", text: "", images: ["picture-0"], outgoing: false },
    {
      id: "m5",
      text: "",
      images: images.slice(0, 10).map((image) => image.artifactId),
      outgoing: false,
    },
    { id: "m6", text: "notes.txt", outgoing: false },
  ]);
  expect(page.displayedSeq).toBe(6);
});

it("keeps full long text and provides the first omitted row as a link to the rest of the chat", () => {
  const text = `${"雪".repeat(99_998)}🌍`;
  const page = miniTranscript(
    snapshot({
      messages: Array.from({ length: 40 }, (_, i) => message(i, text)),
    }),
    target,
  );
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1024 * 1024);
  expect(page.messages.at(-1)?.id).toBe("m39");
  expect(page.messages.at(-1)?.text).toBe(text);
  expect(page.messages[0]).toMatchObject({ id: "m36", overflow: true });
  expect(page.messages[1]?.text).toBe(text);
  expect(page.hasMore).toBe(false);
});

it("never acknowledges an unrepresentable latest reply as displayed", () => {
  const page = miniTranscript(
    snapshot({ messages: [message(4), message(5, "雪".repeat(400_000))] }),
    target,
  );
  expect(page.messages.at(-1)).toMatchObject({ id: "m5", overflow: true });
  expect(page.displayedSeq).toBeNull();
  expect(page.hasMore).toBe(false);
});

it.each<[ThreadMessage["blocks"][number], string]>([
  [{ kind: "meta", text: "Stopped" }, "Stopped"],
  [{ kind: "routine_event", change: "created", name: "Digest" }, 'Created routine "Digest"'],
])("shows a notice, so the chat is read only once its reader could see it", (block, text) => {
  const notice: ThreadMessage = { ...message(5), role: "system", blocks: [block] };
  const page = miniTranscript(snapshot({ messages: [message(4), notice] }), target);
  expect(page.messages.at(-1)).toEqual({ id: "m5", text, outgoing: false });
  expect(page.displayedSeq).toBe(5);
});

it("keeps channel attribution and full visible question and streaming text without protected detail", () => {
  const text = `${"a".repeat(99_998)}🌍`;
  const channel = {
    kind: "channel_message" as const,
    provider: "chat",
    fromAddress: "address",
    fromLabel: "Studio",
    channelId: "channel",
    text,
  };
  const page = miniTranscript(
    snapshot({
      messages: [
        {
          ...message(2),
          role: "user",
          blocks: [channel, { kind: "text", text: "caption" }],
        },
        { ...message(3), blocks: [{ kind: "ask", text, detail: "context" }] },
        {
          ...message(4),
          blocks: [{ kind: "ask", text: "protected", input: "secret", answer: "never" }],
        },
        { ...message(5), id: "progress:run", blocks: [{ kind: "progress", text }] },
        { ...message(6), role: "user", blocks: [{ ...channel, fromLabel: "", text: "hello" }] },
      ],
    }),
    target,
  );
  const { messages } = page;
  expect(messages[0]?.text).toBe(`Studio: ${text}\ncaption`);
  expect(messages[0]?.outgoing).toBe(false);
  expect(messages[1]?.text).toBe(`${text}\n\ncontext`);
  expect(messages[2]?.text).not.toMatch(/protected|never/);
  expect(messages[3]?.text).toBe(text);
  expect(messages[4]).toEqual({ id: "m6", text: "hello", outgoing: false });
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
  const pages = miniChatPages(rpc.threads, target, publish);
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
  const pages = miniChatPages({ get }, target, vi.fn());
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

const waitingRun = { id: "run", status: "waiting_input", userId: "me" } as NonNullable<
  ThreadSnapshot["run"]
>;
const allowOnce = [
  { id: "allow", label: "Allow once" },
  { id: "always", label: "Always allow this tool" },
  { id: "deny", label: "Deny" },
];
type AskBlock = Extract<ThreadMessage["blocks"][number], { kind: "ask" }>;
function asked(block: Partial<AskBlock>, run: typeof waitingRun | null = waitingRun) {
  const blocks = [{ kind: "ask" as const, text: "Which **city**?", ...block }];
  const page = miniTranscript(
    snapshot({ messages: [{ ...message(5), runId: "run", blocks }], run }),
    target,
  );
  return { ...page.messages[0]!, canSend: page.canSend };
}
const cities = [
  { id: "berlin", label: "Berlin" },
  { id: "paris", label: "Paris" },
];

it("offers a question's options and accepts a typed answer", () => {
  expect(asked({ actions: cities, multiple: true })).toEqual({
    id: "m5",
    text: "",
    outgoing: false,
    canSend: true,
    request: { id: "m5", title: "Which city?", options: cities, multiple: true },
  });
  expect(asked({})).toMatchObject({ text: "Which **city**?", canSend: true });
  expect(asked({}).request).toBeUndefined();
  // Half an emoji would stop the native panel from reading the whole page.
  const broken = asked({
    text: "a\ud83d",
    detail: "b\ud83d",
    actions: [{ id: "x", label: "c\ud83d" }],
  });
  expect(broken.request).toMatchObject({
    title: "a\ufffd",
    detail: "b\ufffd",
    options: [{ label: "c\ufffd" }],
  });
});

it.each<[string, Partial<AskBlock>, typeof waitingRun | null, object]>([
  ["the option", { status: "answered", answer: "paris" }, null, { text: "Paris", accepted: true }],
  [
    "every pick",
    { status: "answered", answer: "x", selectedIds: ["berlin"], otherAnswer: "Rome" },
    null,
    { text: "Berlin, Rome", accepted: true },
  ],
  [
    "nothing for an answer with its own message",
    { status: "answered", answer: "Rome", answerMessageId: "m6" },
    null,
    { text: "", accepted: true },
  ],
  [
    "no verdict while its run is between events",
    {},
    { ...waitingRun, status: "running" },
    { text: "", accepted: false },
  ],
  ["a stopped run", {}, null, { text: "No longer active", accepted: false }],
  [
    "someone else's run",
    {},
    { ...waitingRun, userId: "member" },
    { text: "No longer active", accepted: false },
  ],
])("settles a question with %s", (_name, block, run, outcome) => {
  const { request } = asked({ actions: cities, ...block }, run);
  expect(request?.outcome).toEqual(outcome);
  expect(request?.options).toBeUndefined();
});

it("approves only a single action and leaves the rest to the full chat", () => {
  const approval = {
    approvalEffectId: "effect",
    text: "Allow run \\*command\\*?",
    detail: "rm -r build",
    actions: allowOnce,
  };
  expect(asked(approval)).toMatchObject({
    canSend: false,
    request: {
      id: "effect",
      approval: true,
      title: "Allow run *command*?",
      detail: "rm -r build",
      code: true,
      options: [
        { id: "deny", label: "Deny" },
        { id: "allow", label: "Allow once" },
      ],
    },
  });
  for (const special of [
    { actions: [{ id: "allow", label: "Create space" }, allowOnce[2]!] },
    { receipt: { items: [] } },
    { emailEnvelope: { to: [], cc: [] } },
    { routineUpdate: { changes: [] } },
  ] as Partial<AskBlock>[]) {
    const row = asked({ ...approval, ...special });
    expect(row).toMatchObject({ canSend: false, text: "Allow run *command*?" });
    expect(row.request).toBeUndefined();
  }
  expect(asked({ ...approval, status: "answered", answer: "deny" }).request).toEqual({
    id: "effect",
    title: "run *command*",
    outcome: { text: "Denied", accepted: false },
  });
  expect(
    asked({ ...approval, status: "answered", answer: "deny", expired: true }).request?.outcome,
  ).toEqual({ text: "No longer active", accepted: false });
});

it("closes a cached card once its run no longer waits", async () => {
  const ask = {
    ...message(5),
    runId: "run",
    blocks: [{ kind: "ask" as const, text: "Which city?", actions: cities }],
  };
  const run = watch(snapshot({ messages: [ask], run: waitingRun }), {
    events: [{ type: "run.cancelled", runId: "run", payload: {} }],
  });
  try {
    await flush();
    expect(await run.chat.request("m5")).toBeUndefined();
    expect(
      run.publish.mock.calls.map(
        ([page]) => "messages" in page && !!page.messages[0]?.request?.options,
      ),
    ).toEqual([true, false]);
  } finally {
    run.chat.close();
  }
});

it("prepends older history without dropping live messages and stops the feed when closed", async () => {
  const run = watch(snapshot(), {
    events: [{}],
    older: async () => ({ threadId: target.threadId, messages: [message(4)], olderCursor: null }),
  });
  try {
    await flush();
    await run.chat.older();
    expect(run.chat.current).toMatchObject({
      messages: [{ id: "m4" }, { id: "m5" }, { id: "m6", text: "live", seq: 6 }],
      hasMore: false,
      displayedSeq: 6,
    });
  } finally {
    run.chat.close();
  }
  expect(run.feed?.aborted).toBe(true);
  expect(run.chat.current).toBeUndefined();
});

it("drops hidden progress at the row limit, preserving permission changes and full history", async () => {
  const messages = Array.from({ length: 201 }, (_, i) => message(i));
  const run = watch(snapshot({ messages, cursor: 201 }), {
    streamReplies: false,
    events: [
      { seq: 202, type: "run.started", runId: "run", payload: {} },
      { seq: 203, type: "thread.progress", runId: "run", payload: { delta: "hidden" } },
      { seq: 204, type: "computer.takeover.requested", runId: "run", payload: {} },
    ],
  });
  try {
    await flush();
    expect(run.publish.mock.calls).toMatchObject([
      [{ running: false }, 0],
      [{ running: true, canSend: true }, 200],
      [{ running: false, canSend: false }, 200],
    ]);
    expect(run.chat.current?.messages).toHaveLength(200);
    expect(run.chat.current?.displayedSeq).toBe(200);
  } finally {
    run.chat.close();
  }
});

it("finishes a history request even when all older messages are hidden", async () => {
  const run = watch(snapshot(), {
    older: async () => ({
      threadId: target.threadId,
      messages: [{ ...message(4), role: "user", blocks: [{ kind: "delivery" }] }],
      olderCursor: 4,
    }),
  });
  try {
    await flush();
    await run.chat.older();
    expect(run.publish.mock.calls).toMatchObject([
      [{ hasMore: true }, 0],
      [{ hasMore: true }, 1],
    ]);
  } finally {
    run.chat.close();
  }
});

it("keeps live replies on a temporary refresh failure but closes when the server revokes access", async () => {
  for (const status of [503, 403]) {
    const refresh = vi.fn(async () => {
      throw Object.assign(new Error("Cannot refresh"), { status });
    });
    const run = watch(snapshot(), { refresh, events: [{ type: "run.completed", payload: {} }] });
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
  const moved = watch(snapshot(), { events: [{ threadId: "new-thread" }] });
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
