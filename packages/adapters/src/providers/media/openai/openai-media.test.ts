import type { AdapterContext } from "@rakazo/adapter-kit";
import { ATTACHMENT_MAX_BASE64_LENGTH, ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import { FAKE_VIDEO_BASE64 } from "../../../media/fake-media-assets.js";
import { OpenAIMediaGenerationProvider } from "./openai-media.js";

const context: AdapterContext = {
  spaceId: "space",
  userId: "owner",
  operationId: "op",
  traceId: "trace",
  signal: new AbortController().signal,
};
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13];
const JPEG = [0xff, 0xd8, 0xff, 0xe0, 0, 16];
const WEBP = [...Buffer.from("RIFF"), 4, 0, 0, 0, ...Buffer.from("WEBPVP8 ")];
const GIF = [...Buffer.from("GIF89a"), 1, 0];
const b64 = (bytes: number[]) => Buffer.from(bytes).toString("base64");
const image = (bytes: number[]) => ({ created: 1, data: [{ b64_json: b64(bytes) }] });
const json = (value: unknown, init?: ResponseInit) => new Response(JSON.stringify(value), init);
function setup(...responses: Response[]) {
  const fetch = vi.fn<typeof globalThis.fetch>();
  for (const response of responses) fetch.mockResolvedValueOnce(response);
  return {
    fetch,
    provider: new OpenAIMediaGenerationProvider({
      apiKey: "fake-key",
      imageModel: "image-model",
      baseUrl: "https://images.example.test/v1/",
      fetch,
      resolveHostname: async (host) =>
        host === "internal.example.test"
          ? [{ address: "10.0.0.5", family: 4 }]
          : [{ address: "93.184.216.34", family: 4 }],
    }),
  };
}

describe("images API media generation", () => {
  it("sends one generation request and returns the inline image", async () => {
    const { fetch, provider } = setup(json(image(PNG)));
    expect(await provider.generateImage({ prompt: " draw " }, context)).toEqual({
      mimeType: "image/png",
      bytes: new Uint8Array(PNG),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://images.example.test/v1/images/generations");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fake-key");
    expect(JSON.parse(init?.body as string)).toEqual({
      model: "image-model",
      prompt: "draw",
      n: 1,
    });
  });
  it("prices a known model's image from the tokens it used", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        json({ ...image(PNG), usage: { input_tokens: 20, output_tokens: 1_000 } }),
      );
    const provider = new OpenAIMediaGenerationProvider({
      apiKey: "fake-key",
      imageModel: "gpt-image-2",
      fetch,
    });
    // 20 text tokens at $5 and 1,000 image tokens at $30 per million.
    expect(await provider.generateImage({ prompt: "draw" }, context)).toMatchObject({
      costMicros: 30_100,
    });
  });
  it("edits attached pictures through the edits endpoint and prices their tokens", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      json({
        ...image(PNG),
        usage: {
          input_tokens: 520,
          input_tokens_details: { image_tokens: 500 },
          output_tokens: 1_000,
        },
      }),
    );
    const provider = new OpenAIMediaGenerationProvider({
      apiKey: "fake-key",
      imageModel: "gpt-image-1",
      fetch,
    });
    expect(provider.capabilities.imageEdits).toBe(true);
    const images = [
      { bytes: new Uint8Array(PNG), mimeType: "image/png" },
      { bytes: new Uint8Array(JPEG), mimeType: "image/jpeg" },
    ];
    // 20 text tokens at $5, 500 picture tokens at $10 and 1,000 image tokens at $40 per million.
    expect(await provider.generateImage({ prompt: "fix 1", images }, context)).toMatchObject({
      costMicros: 45_100,
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/images/edits");
    expect(JSON.parse(init?.body as string)).toEqual({
      model: "gpt-image-1",
      prompt: "fix 1",
      n: 1,
      images: [
        { image_url: `data:image/png;base64,${b64(PNG)}` },
        { image_url: `data:image/jpeg;base64,${b64(JPEG)}` },
      ],
    });
  });
  it("prices the pictures an edit takes in on gpt-image-2 at its picture rate", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      json({
        ...image(PNG),
        usage: {
          input_tokens: 520,
          input_tokens_details: { image_tokens: 500 },
          output_tokens: 1_000,
        },
      }),
    );
    const provider = new OpenAIMediaGenerationProvider({
      apiKey: "fake-key",
      imageModel: "gpt-image-2",
      fetch,
    });
    const images = [{ bytes: new Uint8Array(PNG), mimeType: "image/png" }];
    // 20 text tokens at $5, 500 picture tokens at $8 and 1,000 image tokens at $30 per million.
    expect(await provider.generateImage({ prompt: "fix", images }, context)).toMatchObject({
      costMicros: 34_100,
    });
  });
  it("leaves an edit to its saved price when the usage does not count its pictures", async () => {
    const usage = { input_tokens: 520, output_tokens: 1_000 };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(json({ ...image(PNG), usage }))
      // An endpoint that does not meter the pictures it took in reports none.
      .mockResolvedValueOnce(
        json({ ...image(PNG), usage: { ...usage, input_tokens_details: { image_tokens: 0 } } }),
      );
    const provider = new OpenAIMediaGenerationProvider({
      apiKey: "fake-key",
      imageModel: "gpt-image-2",
      fetch,
    });
    const images = [{ bytes: new Uint8Array(PNG), mimeType: "image/png" }];
    for (const _response of [1, 2])
      expect(await provider.generateImage({ prompt: "fix", images }, context)).not.toHaveProperty(
        "costMicros",
      );
    // A new image takes in no pictures, so none counted is a whole count.
    fetch.mockResolvedValueOnce(
      json({ ...image(PNG), usage: { ...usage, input_tokens_details: { image_tokens: 0 } } }),
    );
    expect(await provider.generateImage({ prompt: "draw" }, context)).toHaveProperty("costMicros");
  });
  it("refuses pictures to edit on a model that cannot take them", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const provider = new OpenAIMediaGenerationProvider({
      apiKey: "fake-key",
      imageModel: "dall-e-3",
      fetch,
    });
    expect(provider.capabilities.imageEdits).toBe(false);
    const images = [{ bytes: new Uint8Array(PNG), mimeType: "image/png" }];
    await expect(provider.generateImage({ prompt: "fix", images }, context)).rejects.toMatchObject({
      code: "unsupported",
    });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("leaves an image with no input count to its saved price", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(json({ ...image(PNG), usage: { output_tokens: 1_000 } }));
    const provider = new OpenAIMediaGenerationProvider({
      apiKey: "fake-key",
      imageModel: "gpt-image-2",
      fetch,
    });
    expect(await provider.generateImage({ prompt: "draw" }, context)).not.toHaveProperty(
      "costMicros",
    );
  });
  it("defaults to the vendor endpoint", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(json(image(PNG)));
    await new OpenAIMediaGenerationProvider({
      apiKey: "fake-key",
      imageModel: "image-model",
      fetch,
    }).generateImage({ prompt: "draw" }, context);
    expect(fetch.mock.calls[0]![0]).toBe("https://api.openai.com/v1/images/generations");
  });
  it.each([
    ["image/jpeg", JPEG],
    ["image/webp", WEBP],
  ])("reads %s from the image bytes", async (mimeType, bytes) => {
    const { provider } = setup(json(image(bytes)));
    expect(await provider.generateImage({ prompt: "draw" }, context)).toEqual({
      mimeType,
      bytes: new Uint8Array(bytes),
    });
  });
  it.each([
    ["an unsupported format", image(GIF)],
    ["bytes that are not an image", image([...Buffer.from("not an image")])],
    ["base64 with stray characters", { data: [{ b64_json: `${b64(PNG)}@@@@` }] }],
    [
      "base64 with a space inside",
      { data: [{ b64_json: `${b64(PNG).slice(0, 8)} ${b64(PNG).slice(9)}` }] },
    ],
    ["truncated base64", { data: [{ b64_json: b64(PNG).slice(0, -1) }] }],
    ["no images", { data: [] }],
    ["neither inline data nor a link", { data: [{ revised_prompt: "draw" }] }],
  ])("rejects a response with %s", async (_case, body) => {
    const { provider } = setup(json(body));
    await expect(provider.generateImage({ prompt: "draw" }, context)).rejects.toMatchObject({
      code: "provider_failure",
    });
  });
  it("accepts base64 that the server wraps into lines", async () => {
    const { provider } = setup(
      json({ data: [{ b64_json: `${b64(PNG).replace(/(.{8})/g, "$1\n")}\r\n` }] }),
    );
    expect(await provider.generateImage({ prompt: "draw" }, context)).toEqual({
      mimeType: "image/png",
      bytes: new Uint8Array(PNG),
    });
  });
  it("accepts a near-limit image wrapped with CRLF every 76 characters", async () => {
    const bytes = Buffer.alloc(ATTACHMENT_MAX_BYTES);
    Buffer.from(PNG).copy(bytes);
    const wrapped = bytes.toString("base64").replace(/(.{76})/g, "$1\r\n");
    const { provider } = setup(json({ data: [{ b64_json: wrapped }] }));
    const result = await provider.generateImage({ prompt: "draw" }, context);
    expect(result.mimeType).toBe("image/png");
    expect(result.bytes.length).toBe(ATTACHMENT_MAX_BYTES);
  });
  it("keeps a linked image download within the generation deadline", async () => {
    const deadline = new AbortController();
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 180_000 ? deadline.signal : realTimeout(ms),
    );
    try {
      const { provider, fetch } = setup(
        json({ data: [{ url: "https://cdn.example.test/image.png" }] }),
        new Response(new Uint8Array(PNG)),
      );
      await provider.generateImage({ prompt: "draw" }, context);
      const downloadSignal = fetch.mock.calls[1]![1]!.signal!;
      expect(downloadSignal.aborted).toBe(false);
      deadline.abort(new Error("deadline"));
      expect(downloadSignal.aborted).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });
  it("keeps a custom connection's transport and headers off output downloads", async () => {
    const requestFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(json({ data: [{ url: "https://cdn.example.test/image.png" }] }));
    const download = vi.fn<typeof fetch>().mockResolvedValue(new Response(new Uint8Array(PNG)));
    const provider = new OpenAIMediaGenerationProvider({
      apiKey: "",
      imageModel: "gpt-image-2",
      baseUrl: "https://gateway.example.test/prefix/v1",
      gatewayFetch: requestFetch,
      fetch: download,
      resolveHostname: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    await provider.generateImage({ prompt: "draw" }, context);
    expect(provider.pricesListed.image).toBe(false);
    expect(requestFetch).toHaveBeenCalledTimes(1);
    const [url, init] = requestFetch.mock.calls[0]!;
    expect(url).toBe("https://gateway.example.test/prefix/v1/images/generations");
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    expect(String(download.mock.calls[0]![0])).toBe("https://cdn.example.test/image.png");
  });
  it("downloads a linked image without sending the API key", async () => {
    const { provider, fetch } = setup(
      json({ data: [{ url: "https://cdn.example.test/image.png" }] }),
      new Response(new Uint8Array(PNG), {
        headers: { "content-type": "application/octet-stream" },
      }),
    );
    expect(await provider.generateImage({ prompt: "draw" }, context)).toEqual({
      mimeType: "image/png",
      bytes: new Uint8Array(PNG),
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, init] = fetch.mock.calls[1]!;
    expect(String(url)).toBe("https://cdn.example.test/image.png");
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
  });
  it.each([
    ["a private host", "https://internal.example.test/image.png"],
    ["a loopback address", "http://127.0.0.1/image.png"],
  ])("refuses a link to %s", async (_case, url) => {
    const { provider, fetch } = setup(json({ data: [{ url }] }));
    await expect(provider.generateImage({ prompt: "draw" }, context)).rejects.toMatchObject({
      code: "provider_failure",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("refuses a link that redirects", async () => {
    const { provider } = setup(
      json({ data: [{ url: "https://cdn.example.test/image.png" }] }),
      new Response(null, { status: 302, headers: { location: "http://127.0.0.1/private" } }),
    );
    await expect(provider.generateImage({ prompt: "draw" }, context)).rejects.toMatchObject({
      code: "provider_failure",
    });
  });
  it("rejects a linked file that is not an image", async () => {
    const { provider } = setup(
      json({ data: [{ url: "https://cdn.example.test/image.png" }] }),
      new Response("<html>nope</html>", { headers: { "content-type": "image/png" } }),
    );
    await expect(provider.generateImage({ prompt: "draw" }, context)).rejects.toMatchObject({
      code: "provider_failure",
    });
  });
  it.each([
    [429, "rate_limit"],
    [401, "authentication"],
    [403, "authentication"],
    [400, "provider_failure"],
    [503, "provider_failure"],
  ])("sanitizes HTTP %i without retrying", async (status, code) => {
    const { provider, fetch } = setup(
      new Response("private provider response", { status: Number(status) }),
    );
    await expect(provider.generateImage({ prompt: "draw" }, context)).rejects.toThrow(
      `Media generation: ${code}`,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("sanitizes network errors and malformed responses", async () => {
    const { provider, fetch } = setup();
    fetch.mockRejectedValueOnce(new Error("fake-key private endpoint"));
    await expect(provider.generateImage({ prompt: "draw" }, context)).rejects.toMatchObject({
      message: "Media generation: provider_failure",
      diagnostic: "network",
    });
    fetch.mockResolvedValueOnce(new Response("bad JSON"));
    await expect(provider.generateImage({ prompt: "draw" }, context)).rejects.toMatchObject({
      message: "Media generation: provider_failure",
      diagnostic: "invalid_json",
    });
  });
  it("rejects an image over the attachment limit", async () => {
    const { provider } = setup(
      json({ data: [{ b64_json: "A".repeat(ATTACHMENT_MAX_BASE64_LENGTH + 4) }] }),
    );
    await expect(provider.generateImage({ prompt: "draw" }, context)).rejects.toMatchObject({
      code: "output_limit",
    });
  });
  it("stops reading a response body past the limit", async () => {
    const { provider } = setup(new Response(new Uint8Array(ATTACHMENT_MAX_BASE64_LENGTH * 2)));
    await expect(provider.generateImage({ prompt: "draw" }, context)).rejects.toMatchObject({
      code: "output_limit",
    });
  });
  it("rejects invalid prompts and video before HTTP", async () => {
    const { provider, fetch } = setup();
    await expect(provider.generateImage({ prompt: " " }, context)).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(provider.generateVideo({ prompt: "move" }, context)).rejects.toMatchObject({
      code: "unsupported",
    });
    await expect(provider.pollVideo("clip", context)).rejects.toMatchObject({
      code: "unsupported",
    });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("preserves cancellation without making a request", async () => {
    const { provider, fetch } = setup();
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(
      provider.generateImage({ prompt: "draw" }, { ...context, signal: controller.signal }),
    ).rejects.toThrow("cancelled");
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    ["ftp://images.example.test/v1", "image-model"],
    ["https://user:secret@images.example.test/v1", "image-model"],
    ["https://images.example.test/v1?key=secret", "image-model"],
    ["https://images.example.test/v1", "bad model id"],
  ])("rejects base URL %s with model %s", (baseUrl, imageModel) => {
    expect(
      () => new OpenAIMediaGenerationProvider({ apiKey: "fake-key", imageModel, baseUrl }),
    ).toThrow();
  });
});

describe("compatible video generation", () => {
  const baseUrl = "https://gateway.example.test/prefix/openai/v1";
  const videoModel = "lab/[team]video 2";
  const id = "video-1==";
  const provider = (gatewayFetch: typeof fetch) =>
    new OpenAIMediaGenerationProvider({ apiKey: "fixture", baseUrl, videoModel, gatewayFetch });

  it("sends exactly one reference as an inline image on submission only", async () => {
    const gateway = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ id, status: "queued" }))
      .mockResolvedValueOnce(json({ id, status: "in_progress" }));
    const server = provider(gateway);
    expect(server.capabilities.videoImageReference).toBe(true);
    const image = { bytes: new Uint8Array(PNG), mimeType: "image/png" };
    await server.generateVideo({ prompt: "move", durationSeconds: 12, images: [image] }, context);
    expect(JSON.parse(gateway.mock.calls[0]![1]!.body as string)).toEqual({
      model: videoModel,
      prompt: "move",
      seconds: "12",
      input_reference: { image_url: `data:image/png;base64,${b64(PNG)}` },
    });
    await server.pollVideo(id, context);
    expect(gateway.mock.calls[1]![1]!.body).toBeUndefined();
    await expect(
      server.generateVideo({ prompt: "move", images: [image, image] }, context),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(gateway).toHaveBeenCalledTimes(2);
  });

  it("uses only the selected server for submission, progress and content", async () => {
    const bytes = new Uint8Array(Buffer.from(FAKE_VIDEO_BASE64, "base64"));
    const gateway = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({ id, status: "queued", progress: null, polling_url: "https://other.example/job" }),
      )
      .mockResolvedValueOnce(json({ id, status: "in_progress", progress: 40 }))
      .mockResolvedValueOnce(
        json({ id, status: "completed", video_url: "https://other.example/file" }),
      )
      .mockResolvedValueOnce(
        new Response(bytes, { headers: { "content-type": "application/octet-stream" } }),
      );
    const server = provider(gateway);
    expect(await server.generateVideo({ prompt: " move ", durationSeconds: 8 }, context)).toEqual({
      id,
      status: "queued",
    });
    expect(await server.pollVideo(id, context)).toEqual({ id, status: "running", progress: 40 });
    expect(await server.pollVideo(id, context)).toEqual({
      id,
      status: "completed",
      output: { bytes, mimeType: "video/mp4" },
    });
    expect(gateway.mock.calls.map(([url, init]) => [init?.method, url])).toEqual([
      ["POST", `${baseUrl}/videos`],
      ["GET", `${baseUrl}/videos/${id}`],
      ["GET", `${baseUrl}/videos/${id}`],
      ["GET", `${baseUrl}/videos/${id}/content`],
    ]);
    expect(JSON.parse(gateway.mock.calls[0]![1]!.body as string)).toEqual({
      model: videoModel,
      prompt: "move",
      seconds: "8",
    });
    for (const [, init] of gateway.mock.calls) {
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture");
    }
  });

  it("saves even a completed submission for the first poll and omits an absent key", async () => {
    const gatewayFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ id, status: "completed" }));
    const server = new OpenAIMediaGenerationProvider({
      apiKey: "",
      baseUrl,
      videoModel,
      gatewayFetch,
    });
    expect(await server.generateVideo({ prompt: "move" }, context)).toEqual({
      id,
      status: "running",
    });
    expect(gatewayFetch).toHaveBeenCalledTimes(1);
    const init = gatewayFetch.mock.calls[0]![1]!;
    expect(new Headers(init.headers).has("authorization")).toBe(false);
    expect(JSON.parse(init.body as string).seconds).toBe("4");
  });

  it("rejects unsafe IDs, unsupported lengths and ambiguous submission responses without retrying", async () => {
    const gateway = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({ request_id: id }))
      .mockResolvedValueOnce(json({ id: "../file", status: "queued" }));
    const server = provider(gateway);
    await expect(server.pollVideo("../file", context)).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(
      server.generateVideo({ prompt: "move", durationSeconds: 7 }, context),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(gateway).not.toHaveBeenCalled();
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(server.generateVideo({ prompt: "move" }, context)).rejects.toMatchObject({
        diagnostic: "invalid_response",
      });
    expect(gateway).toHaveBeenCalledTimes(2);
  });

  it.each(["\0\0\0\x18ftyp", "\0\0\0\x10ftypavif0000data", "\0\0\0\x10ftypM4A 0000data"])(
    "rejects a truncated or non-video binary download (%#)",
    async (body) => {
      const gateway = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(json({ id, status: "completed" }))
        .mockResolvedValueOnce(
          new Response(body, { headers: { "content-type": "application/octet-stream" } }),
        );
      await expect(provider(gateway).pollVideo(id, context)).rejects.toMatchObject({
        code: "provider_failure",
      });
    },
  );

  it("preserves cancellation before polling", async () => {
    const controller = new AbortController();
    const gateway = vi.fn<typeof fetch>();
    const server = provider(gateway);
    controller.abort(new Error("cancelled"));
    await expect(server.pollVideo(id, { ...context, signal: controller.signal })).rejects.toThrow(
      "cancelled",
    );
    expect(gateway).not.toHaveBeenCalled();
  });
});
