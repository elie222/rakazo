import { describe, expect, it, vi } from "vitest";
import { FakeMediaGenerationProvider } from "../../media/media-generation-provider.js";
import { generateMediaFromTool } from "../../media/media-generation-tools.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolCall } from "./run-tool-gate.js";
import { callMediaTool } from "./run-tools-files.js";

vi.mock("../../media/media-generation-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../media/media-generation-tools.js")>()),
  generateMediaFromTool: vi.fn().mockResolvedValue({ status: "completed", artifactId: "made" }),
}));

function setup(
  options: {
    blocks?: unknown[];
    imageEdits?: boolean;
    threadId?: string;
    gif?: Uint8Array;
    /** Messages the run took in after its source, as a reply to its question or while working. */
    steered?: Record<string, unknown[]>;
  } = {},
) {
  const provider = new FakeMediaGenerationProvider();
  Object.assign(provider.capabilities, { imageEdits: options.imageEdits ?? true });
  const rows: Record<string, { mimeType: string; storageKey: string }> = {
    original: { mimeType: "image/jpeg", storageKey: "key-original" },
    marked: { mimeType: "image/png", storageKey: "key-marked" },
    notes: { mimeType: "application/pdf", storageKey: "key-notes" },
    animation: { mimeType: "image/gif", storageKey: "key-animation" },
  };
  const messages = [
    {
      id: "message",
      threadId: options.threadId ?? "thread",
      blocks: options.blocks ?? [
        { kind: "text", text: "1. make it blue" },
        { kind: "image", artifactId: "original", name: "photo.jpg" },
        { kind: "file", artifactId: "notes", name: "notes.pdf" },
        { kind: "image", artifactId: "marked", name: "photo-marked.png" },
      ],
    },
    ...Object.entries(options.steered ?? {}).map(([id, blocks]) => ({
      id,
      threadId: "thread",
      blocks,
    })),
  ];
  const get = vi.fn(async (key: string) =>
    key === "key-animation" && options.gif ? options.gif : new TextEncoder().encode(key),
  );
  const ctx = {
    deps: {
      prisma: {
        message: {
          findMany: vi.fn(
            async ({ where }: { where: { threadId: string; id: { in: string[] } } }) =>
              messages.filter(
                (message) =>
                  message.threadId === where.threadId && where.id.in.includes(message.id),
              ),
          ),
        },
        steeringMessage: {
          findMany: vi.fn(async () =>
            Object.keys(options.steered ?? {}).map((messageId) => ({ messageId })),
          ),
        },
        artifact: {
          findFirst: vi.fn(async ({ where }: { where: { id: string } }) => rows[where.id] ?? null),
        },
      },
      artifacts: { get },
    },
    run: {
      id: "run",
      spaceId: "space",
      userId: "owner",
      botId: "bot",
      threadId: "thread",
      trigger: "user",
      sourceMessageId: "message",
    },
    thread: { id: "thread", groupId: null, historyCompactionGeneration: 0 },
    source: {},
    context: { signal: new AbortController().signal },
    providers: { media: { image: async () => ({ provider, record: { kind: "connection" } }) } },
  } as unknown as RunContext;
  const call = (args: Record<string, unknown>, recoverOnly = false) =>
    callMediaTool(
      ctx,
      { name: "generate_image", args, executionId: "execution" } as unknown as ToolCall,
      recoverOnly,
    );
  return { call, get };
}

describe("generate_image with attached pictures", () => {
  it("passes the message's pictures in the order they were attached", async () => {
    const { call } = setup();
    await call({ prompt: "make 1 blue", use_attached_images: true });
    expect(vi.mocked(generateMediaFromTool).mock.lastCall?.[0].images).toEqual([
      { bytes: new TextEncoder().encode("key-original"), mimeType: "image/jpeg" },
      { bytes: new TextEncoder().encode("key-marked"), mimeType: "image/png" },
    ]);
  });
  it("sends a GIF as a PNG, which image models can edit", async () => {
    const { default: sharp } = await import("sharp");
    const gif = await sharp({
      create: { width: 4, height: 2, channels: 3, background: "#00ff00" },
    })
      .gif()
      .toBuffer();
    const { call } = setup({
      gif,
      blocks: [{ kind: "image", artifactId: "animation", name: "dance.gif" }],
    });
    await call({ prompt: "make it blue", use_attached_images: true });
    const [image] = vi.mocked(generateMediaFromTool).mock.lastCall?.[0].images ?? [];
    expect(image?.mimeType).toBe("image/png");
    expect(await sharp(image!.bytes).metadata()).toMatchObject({
      format: "png",
      width: 4,
      height: 2,
    });
  });
  it("edits the pictures of a reply the run took in after its source", async () => {
    // The bot asked a question, and the marked-up picture came back as the answer.
    const { call } = setup({
      blocks: [{ kind: "text", text: "draw me a cat" }],
      steered: {
        answer: [
          { kind: "text", text: "1. bigger ears" },
          { kind: "image", artifactId: "original", name: "cat.jpg" },
          { kind: "image", artifactId: "marked", name: "cat-marked.png" },
        ],
      },
    });
    await call({ prompt: "make the ears bigger", use_attached_images: true });
    expect(vi.mocked(generateMediaFromTool).mock.lastCall?.[0].images).toEqual([
      { bytes: new TextEncoder().encode("key-original"), mimeType: "image/jpeg" },
      { bytes: new TextEncoder().encode("key-marked"), mimeType: "image/png" },
    ]);
  });
  it("refuses before generating when nothing can be edited", async () => {
    vi.mocked(generateMediaFromTool).mockClear();
    expect(
      await setup({ blocks: [] }).call({ prompt: "fix", use_attached_images: true }),
    ).toHaveProperty("error");
    expect(
      await setup({ threadId: "other" }).call({ prompt: "fix", use_attached_images: true }),
    ).toHaveProperty("error");
    expect(
      await setup({ imageEdits: false }).call({ prompt: "fix", use_attached_images: true }),
    ).toHaveProperty("error");
    expect(generateMediaFromTool).not.toHaveBeenCalled();
  });
  it("reads no pictures to recover an earlier attempt", async () => {
    const { call, get } = setup();
    await call({ prompt: "fix", use_attached_images: true }, true);
    expect(get).not.toHaveBeenCalled();
    expect(vi.mocked(generateMediaFromTool).mock.lastCall?.[0].images).toBeUndefined();
  });
});
