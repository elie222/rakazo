import { MediaGenerationError } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { OpenAICodexMediaGenerationProvider } from "./openai-codex-media.js";

const FAKE_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

const context = () => ({
  operationId: "op",
  traceId: "trace",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
});

function sseResponse(events: Array<Record<string, unknown>>, status = 200) {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
}

describe("OpenAICodexMediaGenerationProvider", () => {
  it("generates an image through the Codex responses endpoint with the image_generation tool", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      sseResponse([
        {
          type: "response.output_item.done",
          item: {
            type: "image_generation_call",
            status: "completed",
            result: Buffer.from(FAKE_PNG).toString("base64"),
          },
        },
        { type: "response.completed", response: { status: "completed", output: [] } },
      ]),
    );
    const provider = new OpenAICodexMediaGenerationProvider({
      accessToken: "oauth-token",
      accountId: "acct-123",
      imageModel: "gpt-6.3-astra",
      fetch: fetchMock,
    });

    const result = await provider.generateImage(
      { prompt: "a lighthouse at dawn", images: [{ bytes: FAKE_PNG, mimeType: "image/png" }] },
      context(),
    );

    expect(result.mimeType).toBe("image/png");
    expect(result.bytes).toEqual(FAKE_PNG);
    expect(result.costMicros).toBe(0);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://chatgpt.com/backend-api/codex/responses",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer oauth-token",
          "chatgpt-account-id": "acct-123",
          "OpenAI-Beta": "responses=experimental",
        }),
      }),
    );
    const sent = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(sent).toMatchObject({
      model: "gpt-6.3-astra",
      store: false,
      stream: true,
      tools: [{ type: "image_generation" }],
      tool_choice: "auto",
    });
    expect(sent.input[1].content).toEqual([
      { type: "input_text", text: "a lighthouse at dawn" },
      {
        type: "input_image",
        image_url: `data:image/png;base64,${Buffer.from(FAKE_PNG).toString("base64")}`,
      },
    ]);
  });

  it("maps Codex rate-limit stream errors to rate_limit", async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([
        {
          type: "response.failed",
          response: { error: { code: "usage_limit_reached", message: "Limit reached" } },
        },
      ]),
    );
    const provider = new OpenAICodexMediaGenerationProvider({
      accessToken: "oauth-token",
      imageModel: "gpt-6.3-astra",
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(provider.generateImage({ prompt: "a cat" }, context())).rejects.toMatchObject({
      name: MediaGenerationError.name,
      code: "rate_limit",
    });
  });

  it("fails cleanly when the response contains no generated image", async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([{ type: "response.completed", response: { status: "completed", output: [] } }]),
    );
    const provider = new OpenAICodexMediaGenerationProvider({
      accessToken: "oauth-token",
      imageModel: "gpt-6.3-astra",
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(provider.generateImage({ prompt: "a cat" }, context())).rejects.toMatchObject({
      name: MediaGenerationError.name,
      code: "provider_failure",
    });
  });

  it("forwards compute residency and surfaces terminal stream errors even after an image item", async () => {
    const payload = Buffer.from(
      JSON.stringify({ "https://api.openai.com/auth": { chatgpt_compute_residency: "eu" } }),
    ).toString("base64url");
    const fetchMock = vi.fn<typeof fetch>(async () =>
      sseResponse([
        {
          type: "response.output_item.done",
          item: {
            type: "image_generation_call",
            status: "completed",
            result: Buffer.from(FAKE_PNG).toString("base64"),
          },
        },
        {
          type: "response.failed",
          response: { error: { code: "rate_limit_exceeded", message: "Limit reached" } },
        },
      ]),
    );
    const provider = new OpenAICodexMediaGenerationProvider({
      accessToken: `hdr.${payload}.sig`,
      imageModel: "gpt-6.3-astra",
      fetch: fetchMock,
    });

    await expect(provider.generateImage({ prompt: "a cat" }, context())).rejects.toMatchObject({
      name: MediaGenerationError.name,
      code: "rate_limit",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://chatgpt.com/backend-api/codex/responses",
      expect.objectContaining({
        headers: expect.objectContaining({
          "x-openai-internal-codex-residency": "eu",
        }),
      }),
    );
  });
});
