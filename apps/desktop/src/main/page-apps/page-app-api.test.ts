import { describe, expect, it } from "vitest";
import { lines } from "./page-app-api.js";

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

async function collect(gen: AsyncIterable<string>): Promise<string[]> {
  const result: string[] = [];
  for await (const item of gen) {
    result.push(item);
  }
  return result;
}

describe("lines", () => {
  it("flushes a trailing incomplete UTF-8 sequence at EOF", async () => {
    // 0xE2 0x82 is the first two bytes of the 3-byte UTF-8 sequence for '€' (E2 82 AC).
    const body = streamOf(new Uint8Array([0x61, 0x0a, 0xe2, 0x82]));
    expect(await collect(lines(body))).toEqual(["a", "\uFFFD"]);
  });
});
