import type { AdapterContext } from "@rakazo/adapter-kit";
import { MediaGenerationError } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import {
  OPENAI_CODEX_IMAGE_MODELS,
  OpenAICodexMediaGenerationProvider,
} from "./openai-codex-media.js";

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function fakeCodexJwt(accountId = "acct_test_123"): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
  ).toString("base64url");
  return `${header}.${payload}.sig`;
}

const context = (): AdapterContext => ({
  operationId: "op-1",
  traceId: "trace-1",
  userId: "user-1",
  spaceId: "space-1",
  signal: new AbortController().signal,
});

describe("OpenAICodexMediaGenerationProvider", () => {
  it("calls the ChatGPT Codex responses endpoint with image_generation and decodes the PNG", async () => {
    const token = fakeCodexJwt("acct_codex_42");
    const sse = [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created" })}`,
      `event: response.output_item.done\ndata: ${JSON.stringify({
        type: "response.output_item.done",
        item: { type: "image_generation_call", status: "completed", result: PNG_1X1_BASE64 },
      })}`,
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed" })}`,
    ].join("\n\n");
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const provider = new OpenAICodexMediaGenerationProvider({
      apiKey: token,
      imageModel: OPENAI_CODEX_IMAGE_MODELS[0].id,
      fetch: fetchMock as unknown as typeof fetch,
    });

    const image = await provider.generateImage({ prompt: "A warm orange circle icon" }, context());

    expect(fetchMock).toHaveBeenCalledWith(
      "https://chatgpt.com/backend-api/codex/responses",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: `Bearer ${token}`,
          "chatgpt-account-id": "acct_codex_42",
          "OpenAI-Beta": "responses=experimental",
          originator: "pi",
        }),
      }),
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    const body = JSON.parse(String(init?.body ?? ""));
    expect(body).toMatchObject({
      model: "gpt-6.1-sol",
      store: false,
      stream: true,
      tools: [{ type: "image_generation" }],
    });
    expect(image.mimeType).toBe("image/png");
    expect(image.bytes.byteLength).toBeGreaterThan(0);
  });

  it("maps malformed tokens, HTTP auth/rate-limit errors, and unsupported video", async () => {
    const badTokenProvider = new OpenAICodexMediaGenerationProvider({
      apiKey: "not-a-jwt",
      imageModel: OPENAI_CODEX_IMAGE_MODELS[0].id,
      fetch: vi.fn() as unknown as typeof fetch,
    });
    await expect(badTokenProvider.generateImage({ prompt: "hi" }, context())).rejects.toMatchObject(
      { code: "authentication" },
    );

    const rateLimited = new OpenAICodexMediaGenerationProvider({
      apiKey: fakeCodexJwt(),
      imageModel: OPENAI_CODEX_IMAGE_MODELS[0].id,
      fetch: vi.fn(async () => new Response("{}", { status: 429 })) as unknown as typeof fetch,
    });
    await expect(rateLimited.generateImage({ prompt: "hi" }, context())).rejects.toMatchObject({
      code: "rate_limit",
    });
    await expect(rateLimited.generateVideo()).rejects.toBeInstanceOf(MediaGenerationError);
    await expect(rateLimited.pollVideo()).rejects.toBeInstanceOf(MediaGenerationError);
  });

  it("maps stream-level usage_limit failures to rate_limit", async () => {
    const sse = `event: response.failed\ndata: ${JSON.stringify({
      type: "response.failed",
      response: { error: { code: "usage_limit_reached", message: "limit" } },
    })}\n\n`;
    const provider = new OpenAICodexMediaGenerationProvider({
      apiKey: fakeCodexJwt(),
      imageModel: OPENAI_CODEX_IMAGE_MODELS[0].id,
      fetch: vi.fn(async () => new Response(sse, { status: 200 })) as unknown as typeof fetch,
    });

    await expect(provider.generateImage({ prompt: "hi" }, context())).rejects.toMatchObject({
      code: "rate_limit",
    });
  });
});
