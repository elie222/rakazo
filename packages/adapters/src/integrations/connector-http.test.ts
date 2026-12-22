import { describe, expect, it } from "vitest";
import { readBoundedText } from "./connector-http.js";

describe("readBoundedText", () => {
  it("releases the stream reader lock on completion, truncation, and read error", async () => {
    const encoder = new TextEncoder();

    const normal = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("hello"));
          controller.close();
        },
      }),
    );
    await expect(readBoundedText(normal, 10)).resolves.toEqual({ text: "hello", truncated: false });
    expect(normal.body?.locked).toBe(false);

    const truncated = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("hello world"));
          controller.close();
        },
      }),
    );
    await expect(readBoundedText(truncated, 5)).resolves.toEqual({
      text: "hello",
      truncated: true,
    });
    expect(truncated.body?.locked).toBe(false);

    const failing = new Response(
      new ReadableStream<Uint8Array>({
        pull() {
          throw new Error("stream read failed");
        },
      }),
    );
    await expect(readBoundedText(failing, 10)).rejects.toThrow("stream read failed");
    expect(failing.body?.locked).toBe(false);
  });
});
