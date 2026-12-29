import type { AdapterContext } from "@rakazo/adapter-kit";
import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { toolRequiresApproval } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OpenRouterMediaGenerationProvider } from "../providers/media/openrouter/openrouter-media.js";
import { clearOpenRouterMediaModelsForTest } from "../providers/media/openrouter/openrouter-media-models.js";
import { selectBuiltinToolsForRun } from "../runs/tools/run-tool-selection.js";
import { FakeMediaGenerationProvider } from "./media-generation-provider.js";
import { generateMediaFromTool, IMAGE_EDITS_UNAVAILABLE } from "./media-generation-tools.js";

const run = { id: "run", threadId: "thread", botId: "bot", spaceId: "space", userId: "owner" };
const context: AdapterContext = {
  ...run,
  operationId: "op",
  traceId: "trace",
  signal: new AbortController().signal,
};
function setup() {
  const provider = new FakeMediaGenerationProvider();
  const row = {
    id: "local-job",
    status: "media_pending",
    request: {},
    result: { provider: "fake", jobId: "remote-job" },
  };
  const externalEffect = {
    findFirst: vi.fn().mockResolvedValue(null),
    create: vi
      .fn()
      .mockResolvedValue({ ...row, status: "media_submitting", result: { provider: "fake" } }),
    update: vi.fn().mockResolvedValue(row),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    delete: vi.fn().mockResolvedValue({}),
  };
  const attach = vi.fn().mockResolvedValue({
    artifactId: "artifact",
    block: { kind: "image", artifactId: "artifact", name: "generated.png" },
  });
  const publish = vi.fn();
  const options = {
    name: "generate_image" as const,
    args: { prompt: "draw" } as Record<string, unknown>,
    executionId: "execution",
    provider,
    source: { kind: "hosted" as const },
    prisma: {
      externalEffect,
      artifact: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as PrismaClient,
    context,
    run,
    attach,
    publish,
  };
  return { options, externalEffect, provider, attach, publish, row };
}

describe("bot media tools", () => {
  beforeEach(clearOpenRouterMediaModelsForTest);
  it("uses existing approval and per-bot disable controls, hidden by default", () => {
    for (const name of ["generate_image", "generate_video"])
      expect(toolRequiresApproval(name, false)).toBe(true);
    const base = {
      graphicalToolsAllowed: false,
      groupId: null,
      trigger: "message",
      semanticMemoryEnabled: false,
      messagingChannelRun: false,
    };
    const names = (extra = {}) =>
      selectBuiltinToolsForRun({ ...base, ...extra }).map((tool) => tool.name);
    expect(names()).not.toContain("generate_image");
    expect(names()).not.toContain("generate_video");
    expect(names({ mediaImagesEnabled: true })).toContain("generate_image");
    expect(names({ mediaImagesEnabled: true })).not.toContain("generate_video");
    expect(names({ mediaVideoEnabled: true })).toContain("generate_video");
    expect(
      names({ trigger: "tickets", mediaImagesEnabled: true, mediaVideoEnabled: true }),
    ).not.toContain("generate_image");
    expect(
      names({ trigger: "tickets", mediaImagesEnabled: true, mediaVideoEnabled: true }),
    ).not.toContain("generate_video");
    expect(
      names({ mediaVideoEnabled: true, disabledBuiltinTools: ["generate_video"] }),
    ).not.toContain("generate_video");
  });
  it("checks the model's lengths before reserving a slot and prices and submits the requested clip", async () => {
    const { options, externalEffect } = setup();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json({
          data: [{ id: "lab/clip", name: "Clip", supported_durations: [30, 60] }],
        }),
      )
      .mockResolvedValueOnce(Response.json({ id: "job", status: "pending" }));
    const provider = new OpenRouterMediaGenerationProvider({
      apiKey: "fake",
      videoModel: "lab/clip",
      fetch,
    });
    const price = vi.fn(async () => ({ hold: null }));
    const submit = (durationSeconds?: number) =>
      generateMediaFromTool({
        ...options,
        provider,
        billing: { price, reserve: vi.fn() },
        name: "generate_video",
        args: { prompt: "move", durationSeconds },
      });
    for (const seconds of [undefined, 0, 4, 4.5, 31, 12])
      expect(await submit(seconds)).toHaveProperty("error");
    expect(await submit(15)).toEqual({
      error:
        "The selected video model does not support that duration. Supported durations: 30, 60 seconds.",
    });
    expect(externalEffect.create).not.toHaveBeenCalled();
    expect(await submit(60)).toMatchObject({ status: "queued" });
    expect(price).toHaveBeenCalledWith("video", 0, (provider.prices.videoMicros * 60) / 4);
    expect(JSON.parse(fetch.mock.calls[1]![1]!.body as string)).toMatchObject({
      prompt: "move",
      duration: 60,
    });
  });
  it("formats contiguous supported durations as a range when a length is rejected", async () => {
    const { options, externalEffect } = setup();
    const provider = new OpenRouterMediaGenerationProvider({
      apiKey: "fake",
      videoModel: "lab/range",
      fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
        Response.json({
          data: [{ id: "lab/range", name: "Range", supported_durations: [4, 5, 6, 7, 8, 10, 15] }],
        }),
      ),
    });
    expect(
      await generateMediaFromTool({
        ...options,
        provider,
        name: "generate_video",
        args: { prompt: "move", durationSeconds: 20 },
      }),
    ).toEqual({
      error:
        "The selected video model does not support that duration. Supported durations: 4–8, 10, 15 seconds.",
    });
    expect(externalEffect.create).not.toHaveBeenCalled();
  });
  it.each([400, 422, 502])(
    "releases a video hold only on definite rejection (HTTP %i)",
    async (status) => {
      const { options, externalEffect } = setup();
      const provider = new OpenRouterMediaGenerationProvider({
        apiKey: "fake",
        videoModel: "lab/clip",
        baseUrl: "https://media.example.test/v1",
        fetch: async () => new Response(null, { status }),
      });
      const result = await generateMediaFromTool({
        ...options,
        provider,
        name: "generate_video",
        args: { prompt: "move", durationSeconds: 5 },
        billing: {
          price: async () => ({ hold: { organizationId: "org", micros: 1_000_000 } }),
          reserve: async () => undefined,
        },
      });
      expect(result).toHaveProperty("error");
      expect(externalEffect.create).toHaveBeenCalledOnce();
      if (status === 502) expect(externalEffect.updateMany).not.toHaveBeenCalled();
      else
        expect(externalEffect.updateMany).toHaveBeenCalledWith({
          where: { id: "local-job", status: "media_submitting" },
          data: {
            status: "media_failed",
            result: {
              provider: "openrouter",
              failure: { stage: "provider", code: "invalid_input", diagnostic: `http_${status}` },
            },
          },
        });
    },
  );
  it("passes pictures to edit to the provider, and refuses them where it cannot edit", async () => {
    const { options, provider } = setup();
    const generate = vi.spyOn(provider, "generateImage");
    const images = [{ bytes: new Uint8Array([1]), mimeType: "image/png" }];
    expect(await generateMediaFromTool({ ...options, images })).toMatchObject({
      status: "completed",
    });
    expect(generate).toHaveBeenCalledWith({ prompt: "draw", images }, context);
    const plain = setup();
    Object.assign(plain.provider.capabilities, { imageEdits: false });
    expect(await generateMediaFromTool({ ...plain.options, images })).toEqual({
      error: IMAGE_EDITS_UNAVAILABLE,
    });
    expect(plain.options.prisma.externalEffect.create).not.toHaveBeenCalled();
  });
  it("takes no submission slot for an edit the model cannot take", async () => {
    const { options, provider } = setup();
    Object.assign(provider, { acceptsImageEdits: async () => false });
    const images = [{ bytes: new Uint8Array([1]), mimeType: "image/png" }];
    expect(await generateMediaFromTool({ ...options, images })).toEqual({
      error: IMAGE_EDITS_UNAVAILABLE,
    });
    expect(options.prisma.externalEffect.create).not.toHaveBeenCalled();
  });
  it("reserves before generation and posts stored attachments", async () => {
    const { options, provider, attach, publish, externalEffect } = setup();
    const generate = vi.spyOn(provider, "generateImage");
    expect(await generateMediaFromTool(options)).toEqual({
      status: "completed",
      artifactId: "artifact",
    });
    expect(externalEffect.create.mock.invocationCallOrder[0]).toBeLessThan(
      generate.mock.invocationCallOrder[0]!,
    );
    expect(attach).toHaveBeenCalledWith(
      expect.objectContaining({ mimeType: "image/png" }),
      "generated-local-job.png",
      expect.objectContaining({ id: "local-job" }),
    );
    expect(publish).toHaveBeenCalledTimes(1);
  });
  it("holds the submission's price before generating and settles it with the stored image", async () => {
    const { options, externalEffect, attach, provider } = setup();
    const generate = vi.spyOn(provider, "generateImage");
    const hold = { organizationId: "org", micros: 40_000 };
    externalEffect.create.mockImplementation(async ({ data }) => ({
      id: "local-job",
      status: "media_submitting",
      request: data.request,
      result: data.result,
    }));
    const reserve = vi.fn(async () => undefined);
    const result = await generateMediaFromTool({
      ...options,
      billing: { price: async () => ({ hold }), reserve },
    });
    expect(result).toMatchObject({ status: "completed" });
    expect(reserve).toHaveBeenCalledWith("local-job", "image", hold);
    expect(reserve.mock.invocationCallOrder[0]).toBeLessThan(generate.mock.invocationCallOrder[0]!);
    expect(externalEffect.create.mock.calls[0]?.[0].data.request).toMatchObject({
      heldMicros: 40_000,
    });
    expect(attach.mock.calls[0]?.[2].hold).toEqual({ costMicros: 40_000 });
  });
  it("charges what the provider reported instead of the saved price", async () => {
    const { options, externalEffect, attach, provider } = setup();
    vi.spyOn(provider, "generateImage").mockResolvedValue({
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      mimeType: "image/png",
      costMicros: 12_000,
    });
    externalEffect.create.mockImplementation(async ({ data }) => ({
      id: "local-job",
      status: "media_submitting",
      request: data.request,
      result: data.result,
    }));
    const hold = { organizationId: "org", micros: 40_000 };
    await generateMediaFromTool({
      ...options,
      billing: { price: async () => ({ hold }), reserve: async () => undefined },
    });
    expect(attach.mock.calls[0]?.[2].hold).toEqual({ costMicros: 12_000 });
  });
  it("submits nothing when the credits cannot cover the price", async () => {
    const { options, externalEffect, provider } = setup();
    const generate = vi.spyOn(provider, "generateImage");
    const error = "Not enough credits for this image.";
    expect(
      await generateMediaFromTool({
        ...options,
        billing: { price: async () => ({ error }), reserve: vi.fn() },
      }),
    ).toEqual({ error });
    expect(externalEffect.create).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });
  it("hands an own-key image's model and cost to be recorded, and none for a hosted one", async () => {
    const { options, provider, attach } = setup();
    vi.spyOn(provider, "generateImage").mockResolvedValue({
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      mimeType: "image/png",
      costMicros: 40_000,
    });
    await generateMediaFromTool({
      ...options,
      source: { kind: "connection", connectionId: "connection", model: "lab/draw" },
    });
    expect(attach.mock.calls[0]![2].spend).toEqual({
      role: "image",
      provider: "fake",
      model: "lab/draw",
      costMicros: 40_000,
      estimated: false,
    });
    await generateMediaFromTool({ ...options, executionId: "hosted" });
    expect(attach.mock.calls[1]![2].spend).toBeUndefined();
  });
  it("counts an own-key image whose response names no cost at the model's listed price", async () => {
    const { options, provider, attach } = setup();
    Object.assign(provider, {
      prices: { imageMicros: 52_000, videoMicros: 0 },
      pricesListed: { image: true, video: false },
    });
    await generateMediaFromTool({
      ...options,
      source: { kind: "connection", connectionId: "connection", model: "lab/draw" },
    });
    expect(attach.mock.calls[0]![2].spend).toMatchObject({ costMicros: 52_000, estimated: true });
  });
  it("counts an own-key edit's listed estimate with each picture sent in, as hosted pricing does", async () => {
    const { options, provider, attach } = setup();
    Object.assign(provider, {
      prices: { imageMicros: 52_000, videoMicros: 0 },
      pricesListed: { image: true, video: false },
    });
    const images = [
      { bytes: new Uint8Array([1]), mimeType: "image/png" },
      { bytes: new Uint8Array([2]), mimeType: "image/png" },
    ];
    await generateMediaFromTool({
      ...options,
      images,
      source: { kind: "connection", connectionId: "connection", model: "lab/draw" },
    });
    expect(attach.mock.calls[0]![2].spend).toMatchObject({ costMicros: 156_000, estimated: true });
  });
  it("leaves an own-key image's cost unknown when neither the response nor a listed price says", async () => {
    const { options, provider, attach } = setup();
    Object.assign(provider, { prices: { imageMicros: 200_000, videoMicros: 0 } });
    await generateMediaFromTool({
      ...options,
      source: { kind: "connection", connectionId: "connection", model: "lab/draw" },
    });
    expect(attach.mock.calls[0]![2].spend.costMicros).toBeUndefined();
  });
  it("names an attached image after the format the provider returned", async () => {
    const { options, provider, attach } = setup();
    vi.spyOn(provider, "generateImage").mockResolvedValue({
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
      mimeType: "image/jpeg",
    });
    expect(await generateMediaFromTool(options)).toMatchObject({ status: "completed" });
    expect(attach).toHaveBeenCalledWith(
      expect.objectContaining({ mimeType: "image/jpeg" }),
      "generated-local-job.jpg",
      expect.anything(),
    );
  });
  it("refuses an image in a format generated media does not support", async () => {
    const { options, provider, attach } = setup();
    vi.spyOn(provider, "generateImage").mockResolvedValue({
      bytes: new Uint8Array([0x47, 0x49, 0x46]),
      mimeType: "image/gif",
    } as never);
    expect(await generateMediaFromTool(options)).toHaveProperty("error");
    expect(attach).not.toHaveBeenCalled();
  });
  it("rejects invalid inputs before reserving or billing", async () => {
    const { options, externalEffect } = setup();
    for (const args of [{ prompt: " " }, { prompt: "draw", jobId: "job" }, { jobId: 42 }]) {
      expect(await generateMediaFromTool({ ...options, args })).toHaveProperty("error");
    }
    expect(externalEffect.create).not.toHaveBeenCalled();
  });
  it.each([
    ["generate_image", 8],
    ["generate_video", 2],
  ] as const)("enforces a durable per-run limit on %s", async (name, limit) => {
    const { options, externalEffect, provider } = setup();
    externalEffect.create.mockRejectedValue({ code: "P2002" });
    const generate = vi.spyOn(provider, "generateImage");
    expect(await generateMediaFromTool({ ...options, name })).toMatchObject({
      error: expect.stringContaining("limit reached"),
    });
    expect(externalEffect.create).toHaveBeenCalledTimes(limit);
    expect(generate).not.toHaveBeenCalled();
  });
  it("does not rebill a replayed execution", async () => {
    const { options, externalEffect, row, provider } = setup();
    externalEffect.findFirst.mockResolvedValue(row);
    const generate = vi.spyOn(provider, "generateImage");
    expect(await generateMediaFromTool(options)).toHaveProperty("error");
    expect(generate).not.toHaveBeenCalled();
    expect(externalEffect.create).not.toHaveBeenCalled();
  });
  it("submits and persists async jobs without posting a pending result as a message", async () => {
    const { options, externalEffect, publish } = setup();
    expect(await generateMediaFromTool({ ...options, name: "generate_video" })).toMatchObject({
      status: "queued",
      jobId: "local-job",
    });
    expect(externalEffect.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: "media_pending", result: { provider: "fake", jobId: "fake-video" } },
      }),
    );
    expect(publish).not.toHaveBeenCalled();
  });
  it("scopes polling to the owner, bot and thread and never accepts arbitrary provider IDs", async () => {
    const { options, externalEffect, provider } = setup();
    const poll = vi.spyOn(provider, "pollVideo");
    expect(
      await generateMediaFromTool({
        ...options,
        name: "generate_video",
        args: { jobId: "foreign" },
      }),
    ).toHaveProperty("error");
    expect(externalEffect.findFirst).toHaveBeenCalledWith({
      where: {
        id: "foreign",
        kind: "media_generation_job",
        spaceId: "space",
        run: { userId: "owner", botId: "bot", threadId: "thread" },
      },
    });
    expect(poll).not.toHaveBeenCalled();
  });
  it("resumes a saved job and posts completed video once", async () => {
    const { options, externalEffect, row, provider, publish, attach } = setup();
    row.request = {
      durationSeconds: 60,
      videoMicros: 600_000,
      heldMicros: 600_000,
    };
    externalEffect.findFirst.mockResolvedValue(row);
    const poll = vi.spyOn(provider, "pollVideo").mockResolvedValue({
      id: "remote-job",
      status: "completed",
      output: {
        mimeType: "video/mp4",
        bytes: new TextEncoder().encode("fake mp4"),
        costMicros: 450_000,
      },
    });
    expect(
      await generateMediaFromTool({ ...options, name: "generate_video", args: { jobId: row.id } }),
    ).toMatchObject({ status: "completed", artifactId: "artifact" });
    expect(poll).toHaveBeenCalledWith("remote-job", context);
    expect(attach).toHaveBeenCalledWith(
      expect.objectContaining({ mimeType: "video/mp4" }),
      "generated-local-job.mp4",
      expect.objectContaining({
        id: "local-job",
        hold: { costMicros: 450_000 },
      }),
    );
    expect(publish).toHaveBeenCalledTimes(1);
    externalEffect.findFirst.mockResolvedValue({
      ...row,
      result: { provider: "fake", artifactId: "artifact" },
    });
    await generateMediaFromTool({ ...options, name: "generate_video", args: { jobId: row.id } });
    expect(poll).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
  });
  it.each(["generate_image", "generate_video"] as const)(
    "recovers %s after storage succeeds and publication fails without generating again",
    async (name) => {
      const { options, externalEffect, row, provider, attach, publish } = setup();
      externalEffect.findFirst.mockResolvedValue({
        ...row,
        result: { ...row.result, artifactId: "artifact" },
      });
      const artifact = {
        id: "artifact",
        name: "generated.png",
        mimeType: "image/png",
        size: 4,
      };
      vi.mocked(options.prisma.artifact.findFirst).mockResolvedValue(artifact as never);
      const image = vi.spyOn(provider, "generateImage");
      const poll = vi.spyOn(provider, "pollVideo");
      publish.mockRejectedValueOnce(new Error("publication failed"));
      expect(
        await generateMediaFromTool({
          ...options,
          name,
          args: name === "generate_video" ? { jobId: row.id } : { prompt: "draw" },
        }),
      ).toHaveProperty("error");
      expect(
        await generateMediaFromTool({
          ...options,
          name,
          args: name === "generate_video" ? { jobId: row.id } : { prompt: "draw" },
        }),
      ).toEqual({ status: "completed", artifactId: artifact.id });
      expect(image).not.toHaveBeenCalled();
      expect(poll).not.toHaveBeenCalled();
      expect(attach).not.toHaveBeenCalled();
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ artifactId: artifact.id }),
        row.id,
        artifact.id,
      );
    },
  );
  it("never submits or reserves new work in recovery-only mode", async () => {
    const { options, externalEffect, provider } = setup();
    const submit = vi.spyOn(provider, "generateImage");
    expect(await generateMediaFromTool({ ...options, recoverOnly: true })).toBeUndefined();
    expect(submit).not.toHaveBeenCalled();
    expect(externalEffect.create).not.toHaveBeenCalled();
  });
  it("returns the existing running job when an interrupted poll is still claimed", async () => {
    const { options, externalEffect, row, provider } = setup();
    externalEffect.findFirst.mockResolvedValue(row);
    externalEffect.updateMany.mockResolvedValue({ count: 0 });
    const poll = vi.spyOn(provider, "pollVideo");
    expect(
      await generateMediaFromTool({
        ...options,
        name: "generate_video",
        args: { jobId: row.id },
        recoverOnly: true,
      }),
    ).toEqual({ jobId: row.id, status: "running" });
    expect(poll).not.toHaveBeenCalled();
  });
  it("does not concurrently poll a claimed job", async () => {
    const { options, externalEffect, row, provider } = setup();
    externalEffect.findFirst.mockResolvedValue(row);
    externalEffect.updateMany.mockResolvedValue({ count: 0 });
    const poll = vi.spyOn(provider, "pollVideo");
    expect(
      await generateMediaFromTool({ ...options, name: "generate_video", args: { jobId: row.id } }),
    ).toHaveProperty("error");
    expect(poll).not.toHaveBeenCalled();
  });
  it("releases failed polling claims without resubmitting", async () => {
    const { options, externalEffect, row, provider } = setup();
    externalEffect.findFirst.mockResolvedValue(row);
    vi.spyOn(provider, "pollVideo").mockRejectedValue(new Error("private provider failure"));
    expect(
      await generateMediaFromTool({ ...options, name: "generate_video", args: { jobId: row.id } }),
    ).toMatchObject({ error: expect.not.stringContaining("private") });
    expect(externalEffect.updateMany).toHaveBeenCalledWith({
      where: { id: row.id, status: "media_polling" },
      data: { status: "media_pending" },
    });
  });
  it.each(["image", "video"] as const)(
    "backs out a %s submission whose hold is refused",
    async (kind) => {
      const { options, provider, externalEffect } = setup();
      const generate = vi.spyOn(provider, kind === "video" ? "generateVideo" : "generateImage");
      const hold = { organizationId: "org", micros: 40_000 };
      const reserve = vi.fn(async () => ({ error: "No credits left." }));
      expect(
        await generateMediaFromTool({
          ...options,
          name: `generate_${kind}`,
          billing: { price: async () => ({ hold }), reserve },
        }),
      ).toEqual({ error: "No credits left." });
      expect(reserve).toHaveBeenCalledWith("local-job", kind, hold);
      expect(externalEffect.delete).toHaveBeenCalledWith({ where: { id: "local-job" } });
      expect(generate).not.toHaveBeenCalled();
    },
  );
  it("backs out an image whose hold could not be reserved", async () => {
    const { options, provider, externalEffect } = setup();
    const generate = vi.spyOn(provider, "generateImage");
    const hold = { organizationId: "org", micros: 40_000 };
    const reserve = vi.fn(async () => {
      throw new Error("database unavailable");
    });
    expect(
      await generateMediaFromTool({
        ...options,
        billing: { price: async () => ({ hold }), reserve },
      }),
    ).toHaveProperty("error");
    expect(externalEffect.delete).toHaveBeenCalledWith({ where: { id: "local-job" } });
    expect(generate).not.toHaveBeenCalled();
  });

  it("releases a failed image's hold on the balance", async () => {
    const { options, provider, externalEffect } = setup();
    vi.spyOn(provider, "generateImage").mockRejectedValue(new Error("refused"));
    expect(await generateMediaFromTool(options)).toHaveProperty("error");
    expect(externalEffect.updateMany).toHaveBeenCalledWith({
      where: { id: "local-job", status: "media_submitting" },
      data: {
        status: "media_failed",
        result: { provider: "fake", failure: { stage: "provider", code: "unknown" } },
      },
    });
  });
  it("rejects oversized or wrong-MIME adapter output before storage", async () => {
    const { options, provider, attach, externalEffect } = setup();
    vi.spyOn(provider, "generateImage")
      .mockResolvedValueOnce({
        bytes: new Uint8Array(ATTACHMENT_MAX_BYTES + 1),
        mimeType: "image/png",
      })
      .mockResolvedValueOnce({ bytes: new Uint8Array([1]), mimeType: "video/mp4" });
    expect(await generateMediaFromTool(options)).toHaveProperty("error");
    expect(await generateMediaFromTool(options)).toHaveProperty("error");
    expect(attach).not.toHaveBeenCalled();
    expect(
      externalEffect.updateMany.mock.calls.map(([update]) => update.data.result.failure),
    ).toEqual([
      { stage: "validation", code: "output_limit" },
      { stage: "validation", code: "provider_failure" },
    ]);
  });
});
