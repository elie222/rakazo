import type { AdapterContext } from "@rakazo/adapter-kit";
import { MediaGenerationError } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { XAI_IMAGE_MODELS, XaiMediaGenerationProvider } from "./xai-media.js";

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const context = (): AdapterContext => ({
  operationId: "op-1",
  traceId: "trace-1",
  userId: "user-1",
  spaceId: "space-1",
  signal: new AbortController().signal,
});

describe("XaiMediaGenerationProvider", () => {
  it("posts to xAI's images endpoint with b64_json and returns the decoded PNG", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ data: [{ b64_json: PNG_1X1_BASE64 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const provider = new XaiMediaGenerationProvider({
      apiKey: "xai-oauth-or-api-token",
      imageModel: XAI_IMAGE_MODELS[0].id,
      fetch: fetchMock as unknown as typeof fetch,
    });

    const image = await provider.generateImage(
      { prompt: "A warm minimalist coffee cup" },
      context(),
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.x.ai/v1/images/generations",
      expect.objectContaining({
        method: "POST",
        headers: {
          Authorization: "Bearer xai-oauth-or-api-token",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          response_format: "b64_json",
          model: "grok-imagine-image-2.0",
          prompt: "A warm minimalist coffee cup",
          n: 1,
        }),
      }),
    );
    expect(image.mimeType).toBe("image/png");
    expect(image.bytes.byteLength).toBeGreaterThan(0);
  });

  it("maps authentication failures and rejects video generation", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 403 }));
    const provider = new XaiMediaGenerationProvider({
      apiKey: "bad-token",
      imageModel: XAI_IMAGE_MODELS[0].id,
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(provider.generateImage({ prompt: "hello" }, context())).rejects.toMatchObject({
      code: "authentication",
    });
    await expect(provider.generateVideo()).rejects.toBeInstanceOf(MediaGenerationError);
    await expect(provider.pollVideo()).rejects.toBeInstanceOf(MediaGenerationError);
  });
});
