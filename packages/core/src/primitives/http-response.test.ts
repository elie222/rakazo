import { describe, expect, it, vi } from "vitest";
import {
  isUnauthorizedError,
  ResponseBodyTooLargeError,
  ResponseTooLargeError,
  readBoundedJsonResponse,
  readBoundedResponseBytes,
  readErrorTextWithin,
  readJsonObjectWithin,
  readRequestBodyBytes,
  readRequestBodyText,
  readResponsePrefix,
  readResponseTextPrefix,
  readResponseTextWithin,
  readResponseWithin,
} from "./http-response.js";

const options = {
  maxBytes: 4,
  tooLargeMessage: "Response exceeds the limit.",
  read: <T>(operation: () => Promise<T>) => operation(),
};

describe("readBoundedResponseBytes", () => {
  it("keeps chunk order and accepts exactly the byte limit", async () => {
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2]));
          controller.enqueue(new Uint8Array());
          controller.enqueue(new Uint8Array([3, 4]));
          controller.close();
        },
      }),
    );
    await expect(readBoundedResponseBytes(response, options)).resolves.toEqual(
      new Uint8Array([1, 2, 3, 4]),
    );
    expect(response.body?.locked).toBe(false);
  });

  it("rejects oversized streams without waiting for cancellation", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(5));
        },
        cancel,
      }),
    );
    await expect(readBoundedResponseBytes(response, options)).rejects.toThrow(
      options.tooLargeMessage,
    );
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);
  });

  it("preserves deadline failures and does not begin a rejected read", async () => {
    const reason = new Error("Request deadline elapsed.");
    const read = vi.fn();
    const cancel = vi.fn().mockRejectedValue(new Error("Cleanup failed."));
    const releaseLock = vi.fn();
    const response = {
      body: { getReader: () => ({ read, cancel, releaseLock }) },
    } as unknown as Response;
    await expect(
      readBoundedResponseBytes(response, {
        ...options,
        read: () => Promise.reject(reason),
      }),
    ).rejects.toBe(reason);
    expect(read).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(releaseLock).toHaveBeenCalledOnce();
  });

  it("does not mask a read failure when stream cleanup throws", async () => {
    const reason = new Error("Stream failed.");
    const cancel = vi.fn(() => {
      throw new Error("Cancellation failed.");
    });
    const releaseLock = vi.fn(() => {
      throw new Error("Lock already released.");
    });
    const response = {
      body: { getReader: () => ({ read: () => Promise.reject(reason), cancel, releaseLock }) },
    } as unknown as Response;
    await expect(readBoundedResponseBytes(response, options)).rejects.toBe(reason);
    expect(cancel).toHaveBeenCalledOnce();
    expect(releaseLock).toHaveBeenCalledOnce();
  });

  it("checks the no-stream fallback size and passes its read lazily", async () => {
    const arrayBuffer = vi.fn().mockResolvedValue(new ArrayBuffer(5));
    const response = { body: null, arrayBuffer } as unknown as Response;
    const reason = new Error("Cancelled before reading.");
    await expect(
      readBoundedResponseBytes(response, { ...options, read: () => Promise.reject(reason) }),
    ).rejects.toBe(reason);
    expect(arrayBuffer).not.toHaveBeenCalled();
    await expect(readBoundedResponseBytes(response, options)).rejects.toThrow(
      options.tooLargeMessage,
    );
    arrayBuffer.mockResolvedValue(new ArrayBuffer(4));
    await expect(readBoundedResponseBytes(response, options)).resolves.toEqual(new Uint8Array(4));
  });
});

describe("readResponseWithin", () => {
  const within = {
    maxBytes: 4,
    tooLargeMessage: "Too large.",
    signal: new AbortController().signal,
  };

  it("refuses an oversized declared length before reading and releases the body", async () => {
    const response = new Response("12345", { headers: { "content-length": "5" } });
    const cancel = vi.spyOn(response.body as ReadableStream, "cancel");
    await expect(readResponseWithin(response, within)).rejects.toThrow("Too large.");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("reads a body within the budget and stops when the signal aborts", async () => {
    await expect(readResponseWithin(new Response("1234"), within)).resolves.toEqual(
      new TextEncoder().encode("1234"),
    );
    await expect(readResponseTextWithin(new Response("1234"), within)).resolves.toBe("1234");
    await expect(
      readResponseWithin(new Response("1234"), { ...within, signal: undefined }),
    ).resolves.toEqual(new TextEncoder().encode("1234"));
    const controller = new AbortController();
    const stalled = new Response(new ReadableStream({ start() {} }));
    const pending = readResponseWithin(stalled, { ...within, signal: controller.signal });
    controller.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
  });
});

describe("readResponsePrefix and readResponseTextPrefix", () => {
  it("reads a prefix, reports truncation, cancels the rest, and drops incomplete UTF-8", async () => {
    const cancel = vi.fn();
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("a€b"));
        },
        cancel,
      }),
    );
    // "a" (1 byte) + "€" (3 bytes) = 4 bytes; cutting at 3 bytes splits "€" after 2 bytes.
    await expect(readResponseTextPrefix(response, { maxBytes: 3 })).resolves.toEqual({
      text: "a",
      truncated: true,
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.body?.locked).toBe(false);

    await expect(readResponsePrefix(new Response("abcd"), { maxBytes: 4 })).resolves.toEqual({
      bytes: new TextEncoder().encode("abcd"),
      truncated: false,
    });
  });
});

describe("readErrorTextWithin", () => {
  const within = { maxBytes: 8, timeoutMs: 1_000 };

  it("returns the body text within the budget", async () => {
    await expect(readErrorTextWithin(new Response("bad key"), within)).resolves.toBe("bad key");
  });

  it("reads an oversized body as empty and releases it unread", async () => {
    const declared = new Response("123456789", { headers: { "content-length": "9" } });
    const cancel = vi.spyOn(declared.body as ReadableStream, "cancel");
    await expect(readErrorTextWithin(declared, within)).resolves.toBe("");
    expect(cancel).toHaveBeenCalledOnce();
    await expect(readErrorTextWithin(new Response("123456789"), within)).resolves.toBe("");
  });

  it("reads a failing or stalled body as empty", async () => {
    const failing = new Response(
      new ReadableStream({ pull: (controller) => controller.error(new Error("reset")) }),
    );
    await expect(readErrorTextWithin(failing, within)).resolves.toBe("");
    const controller = new AbortController();
    const stalled = new Response(new ReadableStream({ start() {} }));
    const pending = readErrorTextWithin(stalled, { ...within, signal: controller.signal });
    controller.abort(new Error("stop"));
    await expect(pending).resolves.toBe("");
  });
});

describe("readJsonObjectWithin", () => {
  const within = {
    maxBytes: 64,
    tooLargeMessage: "Too large.",
    signal: new AbortController().signal,
  };

  it("returns a JSON object and reads anything else as empty", async () => {
    await expect(readJsonObjectWithin(new Response('{"error":"no"}'), within)).resolves.toEqual({
      error: "no",
    });
    await expect(readJsonObjectWithin(new Response("<html>"), within)).resolves.toEqual({});
    await expect(readJsonObjectWithin(new Response("3"), within)).resolves.toEqual({});
    await expect(readJsonObjectWithin(new Response('["a"]'), within)).resolves.toEqual({});
  });

  it("still fails an oversized body", async () => {
    await expect(readJsonObjectWithin(new Response("x".repeat(65)), within)).rejects.toThrow(
      "Too large.",
    );
  });
});

describe("readBoundedJsonResponse", () => {
  it("parses a fragmented JSON response", async () => {
    const encoder = new TextEncoder();
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('{"ok":'));
          controller.enqueue(encoder.encode("true}"));
          controller.close();
        },
      }),
    );

    await expect(readBoundedJsonResponse(response, 64)).resolves.toEqual({ ok: true });
  });

  it("rejects and cancels a response with an oversized declared length", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), {
      headers: { "content-length": "65" },
    });

    const failure = readBoundedJsonResponse(response, 64);
    await expect(failure).rejects.toBeInstanceOf(ResponseBodyTooLargeError);
    await expect(failure).rejects.toBeInstanceOf(ResponseTooLargeError);
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it("rejects and cancels a streamed response that crosses the limit", async () => {
    const cancel = vi.fn();
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(65));
        },
        cancel,
      }),
    );

    await expect(readBoundedJsonResponse(response, 64)).rejects.toBeInstanceOf(
      ResponseBodyTooLargeError,
    );
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it("aborts a stalled body read", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }));
    const controller = new AbortController();
    const pending = readBoundedJsonResponse(response, 64, controller.signal);

    controller.abort(new Error("request timed out"));

    await expect(pending).rejects.toThrow("request timed out");
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it("does not read a body once the request is already aborted", async () => {
    const signal = AbortSignal.abort(new Error("request timed out"));

    await expect(readBoundedJsonResponse(new Response('{"ok":true}'), 64, signal)).rejects.toThrow(
      "request timed out",
    );
  });

  it("rejects malformed JSON after a complete bounded read", async () => {
    await expect(readBoundedJsonResponse(new Response("not-json"), 64)).rejects.toBeInstanceOf(
      SyntaxError,
    );
  });
});

describe("readRequestBodyBytes and readRequestBodyText", () => {
  it("reads within limit and returns null on oversized or malformed content-length", async () => {
    const ok = new Request("http://test/", { method: "POST", body: "hello" });
    await expect(readRequestBodyText(ok, 5)).resolves.toBe("hello");

    const over = new Request("http://test/", { method: "POST", body: "hello!" });
    await expect(readRequestBodyBytes(over, 5)).resolves.toBeNull();

    const empty = new Request("http://test/", { method: "POST" });
    await expect(readRequestBodyText(empty, 5)).resolves.toBe("");
  });
});

describe("ResponseTooLargeError", () => {
  it.each([
    ["a declared length", new Response("12345", { headers: { "content-length": "5" } })],
    ["a streamed body", new Response(new Uint8Array(5))],
  ])("names a response over its budget by %s", async (_, response) => {
    const failure = readResponseWithin(response, {
      maxBytes: 4,
      tooLargeMessage: "Response exceeds the limit.",
      signal: new AbortController().signal,
    });
    await expect(failure).rejects.toBeInstanceOf(ResponseTooLargeError);
    await expect(failure).rejects.toThrow("Response exceeds the limit.");
  });
});

describe("isUnauthorizedError", () => {
  it("recognizes only a 401 status", () => {
    expect(isUnauthorizedError({ status: 401 })).toBe(true);
    expect(isUnauthorizedError({ status: 403 })).toBe(false);
    expect(isUnauthorizedError(new Error("401"))).toBe(false);
    expect(isUnauthorizedError(null)).toBe(false);
  });
});
