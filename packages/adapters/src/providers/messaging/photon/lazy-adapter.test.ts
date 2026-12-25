import { createMemoryState } from "@chat-adapter/state-memory";
import type { ChatInstance, WebhookOptions } from "chat";
import { Chat, Message, parseMarkdown } from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decodePhotonThreadId,
  encodePhotonThreadId,
  LazyPhotonAdapter,
  PHOTON_LISTEN_WINDOW_MS,
  PHOTON_STREAM_RETRY_DELAYS_MS,
} from "./lazy-adapter.js";

const fake = vi.hoisted(() => ({
  created: [] as Record<string, unknown>[],
  listens: [] as { durationMs: number; signal: AbortSignal; options: WebhookOptions }[],
  gatewayResponse: undefined as (() => Response) | undefined,
  chat: undefined as ChatInstance | undefined,
  initialize: vi.fn(async (chat: ChatInstance) => {
    fake.chat = chat;
  }),
  postMessage: vi.fn(async () => ({
    id: "msg-1",
    threadId: "imessage:any;-;+15550001111",
    raw: {},
  })),
  resolveSpace: vi.fn(async () => ({
    getMembers: async () => [
      { id: "+15550001111", address: "+15550001111" },
      { id: "+15550003333", address: "+15550003333" },
    ],
    getDisplayName: async () => "Family",
  })),
}));

vi.mock("@photon-ai/chat-adapter-imessage", () => ({
  iMessageAdapter: function iMessageAdapter({
    logger: _logger,
    ...config
  }: Record<string, unknown>) {
    fake.created.push(config);
    return {
      userName: "imessage",
      initialize: fake.initialize,
      postMessage: fake.postMessage,
      resolveSpace: fake.resolveSpace,
      startGatewayListener: async (
        options: WebhookOptions,
        durationMs: number,
        signal: AbortSignal,
      ) => {
        fake.listens.push({ durationMs, signal, options });
        return fake.gatewayResponse?.() ?? new Response(null, { status: 200 });
      },
    };
  },
}));

const chat = {} as ChatInstance;
const credentials = { projectId: "project", projectSecret: "secret" };

beforeEach(() => {
  vi.useFakeTimers();
  fake.created.length = 0;
  fake.listens.length = 0;
  fake.gatewayResponse = undefined;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("LazyPhotonAdapter", () => {
  it("loads Photon's adapter only when first used", async () => {
    const adapter = new LazyPhotonAdapter({ ...credentials, pollInboundMessages: false });
    expect(fake.created).toEqual([]);
    await adapter.postMessage("imessage:any;-;+15550001111", "hello");
    expect(fake.created).toEqual([credentials]);
    expect(fake.postMessage).toHaveBeenCalledWith("imessage:any;-;+15550001111", "hello");
  });

  it("consumes the inbound stream in the polling process and re-arms it", async () => {
    const adapter = new LazyPhotonAdapter({ ...credentials, pollInboundMessages: true });
    await adapter.initialize(chat);
    expect(fake.initialize).toHaveBeenCalledOnce();
    expect(fake.listens).toHaveLength(1);
    expect(fake.listens[0]!.durationMs).toBe(PHOTON_LISTEN_WINDOW_MS);
    await vi.advanceTimersByTimeAsync(PHOTON_LISTEN_WINDOW_MS);
    expect(fake.listens).toHaveLength(2);
    // Each window has its own signal, so abort listeners never accumulate.
    expect(fake.listens[1]!.signal).not.toBe(fake.listens[0]!.signal);

    await adapter.stopPolling();
    expect(fake.listens[1]!.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(PHOTON_LISTEN_WINDOW_MS * 3);
    expect(fake.listens).toHaveLength(2);
  });

  it("cancels the gateway listener response body when a listen window resolves", async () => {
    const cancel = vi.fn(async () => undefined);
    const body = new ReadableStream({ cancel });
    fake.gatewayResponse = () => new Response(body, { status: 200 });

    const adapter = new LazyPhotonAdapter({ ...credentials, pollInboundMessages: true });
    await adapter.initialize(chat);
    await Promise.resolve();

    expect(cancel).toHaveBeenCalledOnce();
    await adapter.stopPolling();
  });

  it("retries a stream delivery whose processing fails, then gives up", async () => {
    const adapter = new LazyPhotonAdapter({ ...credentials, pollInboundMessages: true });
    const real = new Chat({
      userName: "rakazo",
      adapters: { imessage: adapter },
      state: createMemoryState(),
      concurrency: "concurrent",
    });
    const handler = vi.fn(async () => {
      throw new Error("sink down");
    });
    real.onDirectMessage(handler);
    await real.initialize();
    const threadId = "imessage:any;-;+15550001111";
    const message = new Message({
      id: "msg-stream",
      threadId,
      text: "hello",
      formatted: parseMarkdown("hello"),
      author: { userId: "+15550001111", userName: "", fullName: "", isBot: false, isMe: false },
      metadata: { dateSent: new Date(), edited: false },
      attachments: [],
      raw: {},
    });
    // What Photon's adapter does for each message pulled from the stream.
    await fake
      .chat!.processMessage(adapter, threadId, message, fake.listens[0]!.options)
      .catch(() => undefined);
    expect(handler).toHaveBeenCalledTimes(1);
    for (const delay of PHOTON_STREAM_RETRY_DELAYS_MS) await vi.advanceTimersByTimeAsync(delay);
    expect(handler).toHaveBeenCalledTimes(1 + PHOTON_STREAM_RETRY_DELAYS_MS.length);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(handler).toHaveBeenCalledTimes(1 + PHOTON_STREAM_RETRY_DELAYS_MS.length);
    await adapter.stopPolling();
  });

  it("lets the bot download files that arrive on the stream", async () => {
    const adapter = new LazyPhotonAdapter({ ...credentials, pollInboundMessages: true });
    const real = new Chat({
      userName: "rakazo",
      adapters: { imessage: adapter },
      state: createMemoryState(),
      concurrency: "concurrent",
    });
    const received: Message[] = [];
    real.onDirectMessage(async (_thread, message) => {
      received.push(message);
    });
    await real.initialize();
    const threadId = "imessage:any;-;+15550001111";
    const photo = Buffer.from("photo-bytes");
    const memo = Buffer.from("memo-bytes");
    // A Spectrum stream message: a reply wrapping a photo and a voice memo.
    const raw = {
      content: {
        type: "reply",
        content: {
          type: "group",
          items: [
            {
              content: {
                type: "attachment",
                name: "photo.jpg",
                mimeType: "image/jpeg",
                size: photo.length,
                read: async () => photo,
              },
            },
            { content: { type: "voice", mimeType: "audio/x-m4a", read: async () => memo } },
          ],
        },
      },
    };
    // The metadata-only message Photon's adapter builds from it.
    const message = new Message({
      id: "msg-files",
      threadId,
      text: "",
      formatted: parseMarkdown(""),
      author: { userId: "+15550001111", userName: "", fullName: "", isBot: false, isMe: false },
      metadata: { dateSent: new Date(), edited: false },
      attachments: [
        { type: "image", name: "photo.jpg", mimeType: "image/jpeg", size: photo.length },
        { type: "audio", name: "voice", mimeType: "audio/x-m4a", size: 0 },
      ],
      raw,
    });
    await fake.chat!.processMessage(adapter, threadId, message, fake.listens[0]!.options);
    const [image, voice] = received[0]!.attachments;
    expect(await image!.fetchData!()).toEqual(photo);
    expect(image!.size).toBe(photo.length);
    expect(await voice!.fetchData!()).toEqual(memo);
    expect(voice!.size).toBeUndefined();
    await adapter.stopPolling();
  });

  it("keeps stream failures from becoming unhandled rejections", async () => {
    const adapter = new LazyPhotonAdapter({ ...credentials, pollInboundMessages: true });
    await adapter.initialize(chat);
    const failing = Promise.reject(new Error("sink down"));
    fake.listens[0]!.options.waitUntil?.(failing);
    await expect(failing).rejects.toThrow("sink down");
    await adapter.stopPolling();
  });

  it("does not stream in send-only processes or when webhooks deliver inbound", async () => {
    await new LazyPhotonAdapter({ ...credentials, pollInboundMessages: false }).initialize(chat);
    const webhook = new LazyPhotonAdapter({
      ...credentials,
      webhookSecret: "whsec",
      pollInboundMessages: true,
    });
    await webhook.initialize(chat);
    expect(fake.listens).toEqual([]);
    expect(fake.created.at(-1)).toEqual({ ...credentials, webhookSecret: "whsec" });
  });

  it("answers thread-id questions without loading the SDK", () => {
    const adapter = new LazyPhotonAdapter({ ...credentials, pollInboundMessages: false });
    expect(adapter.isDM("imessage:any;-;+15550001111")).toBe(true);
    expect(adapter.isDM("imessage:any;+;chat123~+15550002222")).toBe(false);
    expect(fake.created).toEqual([]);
  });

  it("fetches group participants and display name for group threads, skipping DMs", async () => {
    const adapter = new LazyPhotonAdapter({ ...credentials, pollInboundMessages: false });
    expect(await adapter.fetchGroupInfo("imessage:any;-;+15550001111")).toBeNull();
    expect(fake.created).toEqual([]);

    const info = await adapter.fetchGroupInfo("imessage:any;+;chat123~+15550002222");
    expect(info).toMatchObject({
      channelName: "Family",
      participants: ["+15550001111", "+15550003333"],
    });
    expect(info?.rosterAt).toBeInstanceOf(Date);
    expect(fake.resolveSpace).toHaveBeenCalledWith("imessage:any;+;chat123~+15550002222");
  });
});

describe("Photon thread ids", () => {
  it("round-trips the chat GUID and the pinned line", () => {
    const pinned = { chatGuid: "any;-;+15550001111", phone: "+15550002222" };
    expect(encodePhotonThreadId(pinned)).toBe("imessage:any;-;+15550001111~+15550002222");
    expect(decodePhotonThreadId(encodePhotonThreadId(pinned))).toEqual(pinned);
    expect(decodePhotonThreadId("imessage:any;-;+15550001111")).toEqual({
      chatGuid: "any;-;+15550001111",
    });
  });

  it("rejects foreign or empty ids", () => {
    expect(() => decodePhotonThreadId("telegram:1")).toThrow();
    expect(() => decodePhotonThreadId("imessage:")).toThrow();
  });
});
