import { describe, expect, it, vi } from "vitest";
import { AccountImportError } from "./account-import-archive.js";
import { boundedBody } from "./account-import-route.js";

function chunkStream(chunks: string[]) {
  const encoder = new TextEncoder();
  const cancel = vi.fn();
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index++]));
      } else {
        controller.close();
      }
    },
    cancel,
  });
  return { body, cancel };
}

describe("boundedBody", () => {
  it("releases the reader lock without canceling on normal completion", async () => {
    const { body, cancel } = chunkStream(["ab", "cd"]);
    const getReader = body.getReader.bind(body);
    let readerCancel: ReturnType<typeof vi.spyOn> | undefined;
    vi.spyOn(body, "getReader").mockImplementation(() => {
      const reader = getReader();
      readerCancel = vi.spyOn(reader, "cancel");
      return reader;
    });
    const received: Uint8Array[] = [];

    for await (const chunk of boundedBody(body, 4)) {
      received.push(chunk);
    }

    expect(Buffer.concat(received).toString("utf8")).toBe("abcd");
    expect(body.locked).toBe(false);
    expect(readerCancel).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("cancels and releases the reader lock when the body exceeds maxBytes", async () => {
    const { body, cancel } = chunkStream(["abc", "de", "fg"]);

    let caught: unknown;
    try {
      for await (const _chunk of boundedBody(body, 4)) {
        // consume until the byte limit throws
      }
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AccountImportError);
    expect((caught as AccountImportError).status).toBe(413);
    expect(body.locked).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("cancels and releases the reader lock on early consumer exit", async () => {
    const { body, cancel } = chunkStream(["ab", "cd"]);
    const received: Uint8Array[] = [];

    for await (const chunk of boundedBody(body, 10)) {
      received.push(chunk);
      break;
    }

    expect(Buffer.concat(received).toString("utf8")).toBe("ab");
    expect(body.locked).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
  });
});
