import { ResponseTooLargeError } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import { ProviderHttpError, providerHttp, providerHttpJson } from "./provider-http.js";

describe("providerHttp", () => {
  it("sets bearer auth, JSON headers, redirect:error, and parses a bounded JSON body", async () => {
    let capturedInit: RequestInit | undefined;
    const fetchMock: typeof fetch = vi.fn(async (_url, init) => {
      capturedInit = init;
      return Response.json({ ok: true });
    });

    const result = await providerHttpJson<{ ok: boolean }>({
      url: "https://provider.example.test/v1/items",
      method: "POST",
      bearerToken: "secret-token",
      body: { name: "test" },
      timeoutMs: 5_000,
      fetch: fetchMock,
    });

    expect(result).toEqual({ ok: true });
    expect(capturedInit?.redirect).toBe("error");
    expect(capturedInit?.body).toBe('{"name":"test"}');
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get("authorization")).toBe("Bearer secret-token");
    expect(headers.get("content-type")).toBe("application/json");
  });

  it("cancels unread error bodies and surfaces status and retryAfterMs", async () => {
    const cancel = vi.fn();
    const fetchMock: typeof fetch = vi.fn(
      async () =>
        new Response(new ReadableStream({ cancel }), {
          status: 429,
          headers: { "retry-after": "12" },
        }),
    );

    const failure = providerHttp({
      url: "https://provider.example.test/v1/items",
      fetch: fetchMock,
    });
    await expect(failure).rejects.toMatchObject({
      name: "ProviderHttpError",
      status: 429,
      retryAfterMs: 12_000,
      bodyText: "",
    });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("reads bounded error bodies when readErrorBody is enabled and enforces maxBytes", async () => {
    const fetchMock: typeof fetch = vi.fn(
      async () => new Response('{"message":"bad input"}', { status: 400 }),
    );
    await expect(
      providerHttp({
        url: "https://provider.example.test/v1/items",
        readErrorBody: true,
        fetch: fetchMock,
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ProviderHttpError &&
        error.status === 400 &&
        error.bodyText === '{"message":"bad input"}',
    );

    const oversized: typeof fetch = vi.fn(async () => new Response("x".repeat(65)));
    await expect(
      providerHttpJson({
        url: "https://provider.example.test/v1/items",
        maxBytes: 64,
        fetch: oversized,
      }),
    ).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it("honors caller abort signals while reading the response body", async () => {
    const controller = new AbortController();
    const fetchMock: typeof fetch = vi.fn(
      async () => new Response(new ReadableStream({ start() {} }), { status: 200 }),
    );

    const pending = providerHttpJson({
      url: "https://provider.example.test/v1/items",
      timeoutMs: 30_000,
      signal: controller.signal,
      fetch: fetchMock,
    });
    controller.abort(new Error("caller cancelled"));
    await expect(pending).rejects.toThrow("caller cancelled");
  });
});
