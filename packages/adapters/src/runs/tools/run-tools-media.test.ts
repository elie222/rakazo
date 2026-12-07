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

const pictures = new Map<string, Promise<Uint8Array>>();
/** A real 2 by 2 picture for a storage key, in the format of the row that names it. */
function picture(key: string) {
  if (!pictures.has(key))
    pictures.set(
      key,
      import("sharp").then(async ({ default: sharp }) => {
        const base = sharp({ create: { width: 2, height: 2, channels: 3, background: "#808080" } });
        return key === "key-marked" ? base.png().toBuffer() : base.jpeg().toBuffer();
      }),
    );
  return pictures.get(key)!;
}

function setup(
  options: {
    blocks?: unknown[];
    imageEdits?: boolean;
    threadId?: string;
    gif?: Uint8Array;
    photo?: Uint8Array;
    /** A background helper: its files sit in a message of its own thread that no source names. */
    helper?: boolean;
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
    broken: { mimeType: "image/jpeg", storageKey: "key-broken" },
    lost: { mimeType: "image/jpeg", storageKey: "key-lost" },
  };
  const messages: {
    id: string;
    threadId: string;
    runId?: string;
    blocks: unknown[];
  }[] = [
    {
      id: "message",
      ...(options.helper ? { runId: "run" } : {}),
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
  const get = vi.fn(async (key: string) => {
    if (key === "key-lost") throw new Error("blob missing");
    return key === "key-broken"
      ? new TextEncoder().encode("not a picture")
      : key === "key-animation" && options.gif
        ? options.gif
        : key === "key-original" && options.photo
          ? options.photo
          : await picture(key);
  });
  const ctx = {
    deps: {
      prisma: {
        message: {
          findMany: vi.fn(
            async ({
              where,
            }: {
              where: { threadId: string; runId?: string; id?: { in: string[] } };
            }) =>
              messages.filter(
                (message) =>
                  message.threadId === where.threadId &&
                  (where.id ? where.id.in.includes(message.id) : message.runId === where.runId),
              ),
          ),
        },
        steeringMessage: {
          findMany: vi.fn(async () =>
            Object.keys(options.steered ?? {}).map((messageId) => ({ messageId })),
          ),
        },
        artifact: {
          // As in Prisma, an undefined id filters nothing, so any file matches.
          findFirst: vi.fn(async ({ where }: { where: { id?: string } }) =>
            where.id === undefined ? rows.original : (rows[where.id] ?? null),
          ),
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
      sourceMessageId: options.helper ? "card" : "message",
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
      { bytes: await picture("key-original"), mimeType: "image/jpeg" },
      { bytes: await picture("key-marked"), mimeType: "image/png" },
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
      { bytes: await picture("key-original"), mimeType: "image/jpeg" },
      { bytes: await picture("key-marked"), mimeType: "image/png" },
    ]);
  });
  it("edits the pictures a background helper was given in its own thread", async () => {
    const { call } = setup({ helper: true });
    await call({ prompt: "make 1 blue", use_attached_images: true });
    expect(vi.mocked(generateMediaFromTool).mock.lastCall?.[0].images).toHaveLength(2);
  });
  it("keeps a helper's pictures after a text-only reply reaches it", async () => {
    const { call } = setup({
      helper: true,
      steered: { reply: [{ kind: "text", text: "use warm colours" }] },
    });
    await call({ prompt: "make 1 blue", use_attached_images: true });
    expect(vi.mocked(generateMediaFromTool).mock.lastCall?.[0].images).toHaveLength(2);
  });
  it("leaves out a picture its sender kept out of model turns", async () => {
    const { call } = setup({
      blocks: [
        { kind: "image", artifactId: "original", name: "private.jpg", skipModel: true },
        { kind: "image", artifactId: "marked", name: "shared.png" },
      ],
    });
    await call({ prompt: "fix", use_attached_images: true });
    expect(vi.mocked(generateMediaFromTool).mock.lastCall?.[0].images).toEqual([
      { bytes: await picture("key-marked"), mimeType: "image/png" },
    ]);
  });
  it("tells the bot when an attached picture cannot be read", async () => {
    vi.mocked(generateMediaFromTool).mockClear();
    const { call } = setup({
      blocks: [{ kind: "image", artifactId: "broken", name: "broken.jpg" }],
    });
    expect(await call({ prompt: "fix", use_attached_images: true })).toEqual({
      error: "An attached picture could not be read.",
    });
    expect(generateMediaFromTool).not.toHaveBeenCalled();
  });
  it("tells the bot when an attached picture's file is missing from storage", async () => {
    vi.mocked(generateMediaFromTool).mockClear();
    const { call } = setup({ blocks: [{ kind: "image", artifactId: "lost", name: "lost.jpg" }] });
    expect(await call({ prompt: "fix", use_attached_images: true })).toEqual({
      error: "An attached picture could not be read.",
    });
    expect(generateMediaFromTool).not.toHaveBeenCalled();
  });
  it("does not edit the marked copy as the picture to change when the original is gone", async () => {
    vi.mocked(generateMediaFromTool).mockClear();
    const { call } = setup({
      blocks: [
        { kind: "image", artifactId: "deleted", name: "photo.jpg" },
        { kind: "image", artifactId: "marked", name: "photo-marked.png" },
      ],
    });
    expect(await call({ prompt: "fix", use_attached_images: true })).toHaveProperty("error");
    expect(generateMediaFromTool).not.toHaveBeenCalled();
  });
  it("reads no file for a stored picture that names none", async () => {
    vi.mocked(generateMediaFromTool).mockClear();
    const { call } = setup({
      blocks: [
        { kind: "image", name: "photo.jpg" },
        { kind: "image", artifactId: "marked", name: "photo-marked.png" },
      ],
    });
    expect(await call({ prompt: "fix", use_attached_images: true })).toHaveProperty("error");
    expect(generateMediaFromTool).not.toHaveBeenCalled();
  });
  it("sends a photo turned upright, as the marked copy is", async () => {
    const { default: sharp } = await import("sharp");
    // Stored 2 wide and 2 tall would hide a turn, so the photo is made 4 by 2 and turned to 2 by 4.
    const photo = await sharp({
      create: { width: 4, height: 2, channels: 3, background: "#808080" },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const { call } = setup({
      blocks: [{ kind: "image", artifactId: "original", name: "photo.jpg" }],
      photo,
    });
    await call({ prompt: "fix", use_attached_images: true });
    const [image] = vi.mocked(generateMediaFromTool).mock.lastCall?.[0].images ?? [];
    expect(await sharp(image!.bytes).metadata()).toMatchObject({ width: 2, height: 4 });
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
