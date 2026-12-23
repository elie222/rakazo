import { describe, expect, it } from "vitest";
import { createPageAppApi } from "./page-app-api.js";

describe("createPageAppApi.followSource", () => {
  it("skips malformed SSE data lines instead of aborting the stream", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: {malformed\n"));
        controller.enqueue(encoder.encode('data: {"type":"tick","everySeconds":30}\n'));
        controller.close();
      },
    });
    const api = createPageAppApi(
      "https://rakazo.example.test",
      "token-1",
      async () => new Response(stream, { status: 200 }),
    );
    const ticks: unknown[] = [];
    for await (const tick of api.followSource("src-1", 1, new AbortController().signal)) {
      ticks.push(tick);
    }
    expect(ticks).toEqual([{ type: "tick", everySeconds: 30 }]);
  });
});
