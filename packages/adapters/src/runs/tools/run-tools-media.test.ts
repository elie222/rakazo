import { describe, expect, it, vi } from "vitest";
import { FakeMediaGenerationProvider } from "../../media/media-generation-provider.js";
import { IMAGE_EDITS_UNAVAILABLE } from "../../media/media-generation-tools.js";
import { aiRecipient } from "../../models/ai-consent.js";
import type { RunContext } from "../assembly/run-context.js";
import { fakePrisma } from "../executor/executor.test-support.js";
import type { ToolCall } from "./run-tool-gate.js";
import { attachedSourceImages, callMediaTool } from "./run-tools-files.js";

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
    videoImageReference?: boolean;
    threadId?: string;
    gif?: Uint8Array;
    photo?: Uint8Array;
    marked?: Uint8Array;
    /** Messages the run took in after its source, as a reply to its question or while working. */
    steered?: Record<string, unknown[]>;
    /** A message sent while the run works, linked to it before the bot has taken it in. */
    waiting?: unknown[];
    /** A helper's run: its source is a card in its parent's chat and its pictures came with it. */
    helper?: boolean;
    /** The member declined the service the pictures would go to. */
    declined?: boolean;
    /** The pictures go to the deployment's own service, not a connection of the member's. */
    hosted?: boolean;
    /** This call already made its image, stored as the `generated` file. */
    generated?: boolean;
    /** The run can use a computer. */
    computer?: boolean;
    /** Organization is on a free trial with no credits for hosted media. */
    trial?: boolean;
    /** Trigger for the run. */
    trigger?: string;
  } = {},
) {
  const provider = new FakeMediaGenerationProvider();
  Object.assign(provider.capabilities, {
    imageEdits: options.imageEdits ?? true,
    videoImageReference: options.videoImageReference,
  });
  const submit = vi.spyOn(provider, "generateVideo");
  const enqueue = vi.fn().mockResolvedValue(undefined);
  const createJob = vi.fn(async ({ data }: { data: { request: unknown } }) => ({
    id: "job",
    ...data,
  }));
  if (options.trial) Object.assign(provider.prices, { imageMicros: 50_000, videoMicros: 800_000 });
  const rows: Record<string, { mimeType: string; storageKey: string; botId?: string }> = {
    original: { mimeType: "image/jpeg", storageKey: "key-original" },
    marked: { mimeType: "image/png", storageKey: "key-marked" },
    notes: { mimeType: "application/pdf", storageKey: "key-notes" },
    animation: { mimeType: "image/gif", storageKey: "key-animation" },
    broken: { mimeType: "image/jpeg", storageKey: "key-broken" },
    lost: { mimeType: "image/jpeg", storageKey: "key-lost" },
    generated: { mimeType: "image/png", storageKey: "key-generated" },
    elsewhere: { mimeType: "image/png", storageKey: "key-marked", botId: "other-bot" },
  };
  const messages: {
    id: string;
    threadId: string;
    runId?: string;
    role?: string;
    blocks: unknown[];
  }[] = [
    {
      id: "message",
      threadId: options.threadId ?? "thread",
      ...(options.helper ? { runId: "run" } : {}),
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
    ...(options.waiting
      ? [{ id: "waiting", threadId: "thread", runId: "run", blocks: options.waiting }]
      : []),
  ];
  const get = vi.fn(async (key: string) => {
    if (key === "key-lost") throw new Error("blob missing");
    return key === "key-broken"
      ? new TextEncoder().encode("not a picture")
      : key === "key-animation" && options.gif
        ? options.gif
        : key === "key-original" && options.photo
          ? options.photo
          : key === "key-marked" && options.marked
            ? options.marked
            : await picture(key);
  });
  const copyEarlierFiles = vi.fn();
  const publishedBlocks: unknown[][] = [];
  const readFile = vi.fn(async (_computer: unknown, path: string) => {
    if (!path.endsWith("frame.png")) throw new Error("not found");
    return picture("key-marked");
  });
  const ctx = {
    deps: {
      jobs: { enqueue },
      events: { notify: vi.fn(async () => {}) },
      prisma: fakePrisma({
        deploymentSettings: {
          findUnique: vi.fn(async () => ({ modelCreditsEnabled: Boolean(options.trial) })),
        },
        space: {
          findUnique: vi.fn(async () => ({ organizationId: "org-1" })),
        },
        // A trial without credits left for media.
        $connect: vi.fn(),
        $queryRaw: vi.fn(async () => [{ mode: null, balanceMicros: 0n, total: 0n, lapsed: 0n }]),
        billingAccount: {
          findUnique: vi.fn(async () => ({ status: options.trial ? "trialing" : "active" })),
        },
        thread: {
          update: vi.fn(async () => ({ nextMessageSeq: 2, nextEventSeq: 2, spaceId: "space" })),
        },
        run: {
          findUnique: vi.fn(async () => ({ status: "running" })),
        },
        message: {
          create: vi.fn(
            async ({
              data,
            }: {
              data: { threadId: string; runId?: string; role?: string; blocks: unknown[] };
            }) => {
              publishedBlocks.push(data.blocks);
              const created = { id: `msg-${publishedBlocks.length}`, seq: 1, ...data };
              messages.push(created);
              return created;
            },
          ),
          update: vi.fn(
            async ({ where, data }: { where: { id: string }; data: { blocks: unknown[] } }) => {
              const target = messages.find((message) => message.id === where.id);
              if (target) target.blocks = data.blocks;
              return target ?? { id: where.id, blocks: data.blocks };
            },
          ),
          findMany: vi.fn(
            async ({
              where,
            }: {
              where: { threadId: string; runId?: string; role?: string; id?: { in: string[] } };
            }) =>
              messages.filter(
                (message) =>
                  message.threadId === where.threadId &&
                  (!where.role || (message.role ?? "user") === where.role) &&
                  (where.id ? where.id.in.includes(message.id) : message.runId === where.runId),
              ),
          ),
        },
        steeringMessage: {
          findMany: vi.fn(async () =>
            Object.keys(options.steered ?? {}).map((messageId) => ({ messageId })),
          ),
        },
        externalEffect: {
          create: createJob,
          updateMany: vi.fn(async () => ({ count: 1 })),
          findMany: vi.fn(async () => []),
          findFirst: vi.fn(async () =>
            options.generated
              ? {
                  id: "job",
                  status: "media_completed",
                  result: { provider: provider.id, artifactId: "generated" },
                }
              : null,
          ),
        },
        userModelCredential: { findFirst: vi.fn(async () => ({ provider: "openai" })) },
        aiDataDecision: {
          findMany: vi.fn(async () =>
            options.declined
              ? [
                  {
                    recipientKey: aiRecipient({
                      provider: options.hosted ? provider.id : "openai",
                      use: "model",
                    })!.key,
                  },
                ]
              : [],
          ),
        },
        artifact: {
          // As in Prisma, an undefined id filters nothing, so any file matches.
          findFirst: vi.fn(
            async ({
              where,
            }: {
              where: { id?: string | { in: string[] }; OR?: { botId?: string }[] };
            }) => {
              if (typeof where.id !== "object")
                return where.id === undefined ? rows.original : (rows[where.id] ?? null);
              // A file the bot may see, as chatResourceScope scopes it to the bot's own.
              const id = where.id.in[0]!;
              const row = rows[id];
              const visible = where.OR?.some((scope) => scope.botId === (row?.botId ?? "bot"));
              return row && visible ? { ...row, size: 100 } : null;
            },
          ),
        },
      }),
      artifacts: { get },
      sandbox: { readFile },
    },
    bot: { id: "bot" },
    privateMemberUserId: null,
    tools: { offered: [{ name: "read_file" }] },
    run: {
      id: "run",
      spaceId: "space",
      userId: "owner",
      botId: "bot",
      threadId: "thread",
      trigger: options.trigger ?? (options.helper ? "helper" : "user"),
      sourceMessageId: options.helper ? "card" : "message",
    },
    state: {
      lease: {
        valid: true,
        completed: false,
        retainComputer: false,
        renewedAt: 0,
        handedBack: false,
      },
    },
    thread: { id: "thread", groupId: null, historyCompactionGeneration: 0 },
    source: {},
    computer: {
      available: options.computer ?? false,
      mode: "private",
      get: async () => "computer",
      copyEarlierFiles,
    },
    context: { signal: new AbortController().signal },
    providers: {
      media: {
        image: async () => ({
          provider,
          record: options.hosted
            ? { kind: "hosted" }
            : { kind: "connection", connectionId: "connection", model: "m" },
        }),
      },
    },
  } as unknown as RunContext;
  ctx.providers.media.video = ctx.providers.media.image;
  const call = (args: Record<string, unknown>, recoverOnly = false) =>
    callMediaTool(
      ctx,
      { name: "generate_image", args, executionId: "execution" } as unknown as ToolCall,
      recoverOnly,
    );
  return {
    call,
    video: (args: Record<string, unknown>, recoverOnly = false) =>
      callMediaTool(
        ctx,
        { name: "generate_video", args, executionId: "video" } as ToolCall,
        recoverOnly,
      ),
    submit,
    createJob,
    enqueue,
    get,
    readFile,
    copyEarlierFiles,
    publishedBlocks,
    images: () => attachedSourceImages(ctx),
  };
}

describe("generate_video with a reference picture", () => {
  const args = { prompt: "animate", referenceImage: "photo-marked.png" };

  it("reads only the named attachment and keeps the bytes out of both durable requests", async () => {
    const { video, get, submit, createJob, enqueue } = setup({
      videoImageReference: true,
      imageEdits: false,
    });
    expect(await video(args)).toMatchObject({ status: "queued", jobId: "job" });
    expect(get.mock.calls).toEqual([["key-marked", expect.anything()]]);
    expect(submit.mock.calls[0]?.[0].images).toEqual([
      { mimeType: "image/png", bytes: await picture("key-marked") },
    ]);
    expect(createJob.mock.calls[0]![0].data.request).toEqual({
      tool: "generate_video",
      prompt: "animate",
      executionId: "video",
      mediaSource: { kind: "connection", connectionId: "connection", model: "m" },
      threadGeneration: 0,
    });
    expect(enqueue.mock.calls[0]![0].payload).toEqual({ jobId: "job" });
  });

  it("never adds an attachment to a text-only submission", async () => {
    const { video, get, submit } = setup({ videoImageReference: true });
    await video({ prompt: "animate" });
    expect(get).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledWith({ prompt: "animate" }, expect.anything());
  });

  it("does not submit a text-only video when the reference is unreadable", async () => {
    const { video, submit, createJob } = setup({
      videoImageReference: true,
      blocks: [{ kind: "image", artifactId: "broken", name: args.referenceImage }],
    });
    expect(await video(args)).toHaveProperty("error");
    expect(createJob).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("refuses ambiguous, hidden or unavailable references before reading or reserving", async () => {
    const block = { kind: "image", artifactId: "marked", name: args.referenceImage };
    for (const options of [
      { videoImageReference: false },
      { hosted: true, trial: true },
      { threadId: "other" },
      { blocks: [{ ...block, skipModel: true }] },
      { steered: { reply: [{ ...block, artifactId: "original" }] } },
    ]) {
      const { video, get, createJob, publishedBlocks } = setup({
        videoImageReference: true,
        ...options,
      });
      expect(await video(args)).toHaveProperty("error");
      expect(publishedBlocks).toEqual([]);
      expect(get).not.toHaveBeenCalled();
      expect(createJob).not.toHaveBeenCalled();
    }
  });

  it("accepts only a single filename at submission and never reads a computer file", async () => {
    const { video, get, readFile } = setup({ videoImageReference: true, computer: true });
    for (const referenceImage of [
      ["photo.jpg", "photo-marked.png"],
      "https://example.test/frame.png",
      "frames/frame.png",
      "",
    ]) {
      expect(await video({ ...args, referenceImage })).toHaveProperty("error");
    }
    expect(await video({ ...args, durationSeconds: 7 })).toHaveProperty("error");
    expect(await video({ ...args, images: ["original"] })).toHaveProperty("error");
    expect(await video({ ...args, use_attached_images: true })).toHaveProperty("error");
    expect(get).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it("returns a saved result on replay or recovery without rereading or resubmitting", async () => {
    const { video, get, submit } = setup({ videoImageReference: true, generated: true });
    expect(await video({ jobId: "job", referenceImage: args.referenceImage })).toHaveProperty(
      "error",
    );
    for (const recoverOnly of [false, true])
      expect(await video(args, recoverOnly)).toMatchObject({ status: "completed" });
    expect(get).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });
});

describe("generate_image with attached pictures", () => {
  it("passes the message's pictures in the order they were attached", async () => {
    const { images } = setup();
    expect(await images()).toEqual([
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
    const { images } = setup({
      gif,
      blocks: [{ kind: "image", artifactId: "animation", name: "dance.gif" }],
    });
    const [image] = await images();
    expect(image?.mimeType).toBe("image/png");
    expect(await sharp(image!.bytes).metadata()).toMatchObject({
      format: "png",
      width: 4,
      height: 2,
    });
  });
  it("edits the pictures of a reply the run took in after its source", async () => {
    // The bot asked a question, and the marked-up picture came back as the answer.
    const { images } = setup({
      blocks: [{ kind: "text", text: "draw me a cat" }],
      steered: {
        answer: [
          { kind: "text", text: "1. bigger ears" },
          { kind: "image", artifactId: "original", name: "cat.jpg" },
          { kind: "image", artifactId: "marked", name: "cat-marked.png" },
        ],
      },
    });
    expect(await images()).toEqual([
      { bytes: await picture("key-original"), mimeType: "image/jpeg" },
      { bytes: await picture("key-marked"), mimeType: "image/png" },
    ]);
  });
  it("edits the pictures a helper was started with", async () => {
    const { images } = setup({ helper: true });
    expect(await images()).toEqual([
      { bytes: await picture("key-original"), mimeType: "image/jpeg" },
      { bytes: await picture("key-marked"), mimeType: "image/png" },
    ]);
  });
  it("leaves out a photo the bot has not taken in yet", async () => {
    const { images } = setup({
      blocks: [{ kind: "text", text: "draw me a cat" }],
      waiting: [{ kind: "image", artifactId: "original", name: "dog.jpg" }],
    });
    expect(await images()).toEqual([]);
  });
  it("leaves out a picture its sender kept out of model turns", async () => {
    const { images } = setup({
      blocks: [
        { kind: "image", artifactId: "original", name: "private.jpg", skipModel: true },
        { kind: "image", artifactId: "marked", name: "shared.png" },
      ],
    });
    expect(await images()).toEqual([{ bytes: await picture("key-marked"), mimeType: "image/png" }]);
  });
  it("tells the bot when an attached picture cannot be read", async () => {
    const { call } = setup({
      blocks: [{ kind: "image", artifactId: "broken", name: "broken.jpg" }],
    });
    expect(await call({ prompt: "fix", use_attached_images: true })).toEqual({
      error: "An attached picture could not be read.",
    });
  });
  it("tells the bot when an attached picture's file is missing from storage", async () => {
    const { call } = setup({ blocks: [{ kind: "image", artifactId: "lost", name: "lost.jpg" }] });
    expect(await call({ prompt: "fix", use_attached_images: true })).toEqual({
      error: "An attached picture could not be read.",
    });
  });
  it("does not edit the marked copy as the picture to change when the original is gone", async () => {
    const { call } = setup({
      blocks: [
        { kind: "image", artifactId: "deleted", name: "photo.jpg" },
        { kind: "image", artifactId: "marked", name: "photo-marked.png" },
      ],
    });
    expect(await call({ prompt: "fix", use_attached_images: true })).toEqual({
      error: "An attached picture could not be read.",
    });
  });
  it("reads no file for a stored picture that names none", async () => {
    const { call } = setup({
      blocks: [
        { kind: "image", name: "photo.jpg" },
        { kind: "image", artifactId: "marked", name: "photo-marked.png" },
      ],
    });
    expect(await call({ prompt: "fix", use_attached_images: true })).toEqual({
      error: "An attached picture could not be read.",
    });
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
    const { images } = setup({
      blocks: [{ kind: "image", artifactId: "original", name: "photo.jpg" }],
      photo,
    });
    const [image] = await images();
    expect(await sharp(image!.bytes).metadata()).toMatchObject({ width: 2, height: 4 });
  });
  it("counts a picture as it is sent, which turning it upright can make larger", async () => {
    const { default: sharp } = await import("sharp");
    const noise = (bytes: number) => {
      const data = Buffer.alloc(bytes);
      let state = 1;
      for (let at = 0; at < bytes; at++) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        data[at] = state & 255;
      }
      return data;
    };
    const stored = sharp(noise(3000 * 2400 * 3), {
      raw: { width: 3000, height: 2400, channels: 3 },
    }).jpeg({ quality: 50 });
    const upright = await stored.clone().toBuffer();
    const sideways = await stored.withMetadata({ orientation: 6 }).toBuffer();
    // Together with either photo as stored, this picture is within the 20 MiB an edit may hold.
    const marked = await sharp(noise(2430 * 2430 * 3), {
      raw: { width: 2430, height: 2430, channels: 3 },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();
    expect(sideways.byteLength + marked.byteLength).toBeLessThan(20 * 1024 * 1024);
    expect(await setup({ photo: upright, marked }).images()).toHaveLength(2);
    // The bot is told the pictures are too large, not that one could not be read.
    await expect(setup({ photo: sideways, marked }).images()).rejects.toThrow(
      "The attached pictures are too large to edit: together they are over 20 MB.",
    );
  });
  it("refuses before generating when nothing can be edited", async () => {
    const nothing = { error: "No picture is attached to this message." };
    expect(await setup({ blocks: [] }).call({ prompt: "fix", use_attached_images: true })).toEqual(
      nothing,
    );
    expect(
      await setup({ threadId: "other" }).call({ prompt: "fix", use_attached_images: true }),
    ).toEqual(nothing);
    expect(
      await setup({ imageEdits: false }).call({ prompt: "fix", use_attached_images: true }),
    ).toEqual({ error: IMAGE_EDITS_UNAVAILABLE });
  });
  it("edits on the member's own connection even after its service was declined", async () => {
    const { call, get } = setup({ declined: true });
    await call({ prompt: "fix", use_attached_images: true });
    expect(get).toHaveBeenCalled();
  });
  it("reads no picture for a declined service the deployment falls back to", async () => {
    const { call, get } = setup({ declined: true, hosted: true });
    expect(await call({ prompt: "fix", use_attached_images: true })).toHaveProperty("error");
    expect(get).not.toHaveBeenCalled();
  });
  it("reads no pictures to recover an earlier attempt", async () => {
    const { call, get } = setup();
    await call({ prompt: "fix", use_attached_images: true }, true);
    expect(get).not.toHaveBeenCalled();
  });
});

describe("generate_image with named pictures", () => {
  it("edits the pictures the bot names, in order, instead of the attached ones", async () => {
    const { call, get, readFile } = setup({ generated: true, computer: true });
    expect(
      await call({ prompt: "same face", images: ["frames/frame.png", "generated"] }),
    ).toMatchObject({ status: "completed" });
    expect(readFile).toHaveBeenCalledWith(
      "computer",
      expect.stringMatching(/frames\/frame\.png$/),
      expect.anything(),
      expect.anything(),
    );
    expect(get.mock.calls).toEqual([["key-generated", expect.anything()]]);
    expect(readFile.mock.invocationCallOrder[0]).toBeLessThan(get.mock.invocationCallOrder[0]!);
  });
  it("refuses a chat file the bot may not see", async () => {
    const { call, get } = setup();
    expect(await call({ prompt: "fix", images: ["elsewhere"] })).toEqual({
      error: "Picture 1: no chat file with that artifactId.",
    });
    expect(get).not.toHaveBeenCalled();
  });
});

describe("generate_image on a computer", () => {
  it("queues the image for the computer and returns where it will be", async () => {
    const { call, copyEarlierFiles } = setup({ generated: true, computer: true });
    expect(await call({ prompt: "a cat" })).toEqual({
      status: "completed",
      artifactId: "generated",
      path: "attachments/generated.png",
    });
    expect(copyEarlierFiles).toHaveBeenCalledWith([
      expect.objectContaining({ artifactId: "generated", mimeType: "image/png" }),
    ]);
  });
  it("returns only the attachment without a computer", async () => {
    const { call, copyEarlierFiles } = setup({ generated: true });
    expect(await call({ prompt: "a cat" })).toEqual({
      status: "completed",
      artifactId: "generated",
    });
    expect(copyEarlierFiles).not.toHaveBeenCalled();
  });
});

describe("trial media refusal card", () => {
  it("posts one inline trial_upgrade card per interactive run when media is blocked on a trial", async () => {
    const { call, publishedBlocks } = setup({ hosted: true, trial: true });
    const first = await call({ prompt: "a cat" });
    const second = await call({ prompt: "a dog" });
    expect(first).toEqual({
      error:
        "Image and video generation is unavailable during a trial. It starts with the paid plan.",
    });
    expect(second).toEqual(first);
    expect(publishedBlocks).toEqual([[{ kind: "trial_upgrade", feature: "media" }]]);
  });

  it("does not post a trial_upgrade card during unattended routine runs", async () => {
    const { call, publishedBlocks } = setup({ hosted: true, trial: true, trigger: "routine" });
    await call({ prompt: "a cat" });
    expect(publishedBlocks).toEqual([]);
  });
});
