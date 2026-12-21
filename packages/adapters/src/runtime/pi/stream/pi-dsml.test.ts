import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { DSML_ERROR, rejectTextToolCalls } from "./pi-dsml.js";

it("rejects a held call when the stream fails without its text", async () => {
  const failed = { content: [], stopReason: "error" } as unknown as AssistantMessage;
  const chunks = [`~~~xml\n<|DSML|calls>\n~~~\n${"Plain text.\n".repeat(10)}`, "<|DSML|calls>x"];
  async function* events(): AsyncGenerator<AssistantMessageEvent> {
    for (const delta of chunks)
      yield { type: "text_delta", contentIndex: 0, delta, partial: failed };
    yield { type: "error", reason: "error", error: failed };
  }

  const seen: AssistantMessageEvent[] = [];
  for await (const event of rejectTextToolCalls(events())) seen.push(event);

  expect(seen.map((event) => (event.type === "text_delta" ? event.delta : event.type))).toEqual([
    chunks[0],
    "error",
  ]);
  expect(seen.at(-1)).toMatchObject({ error: { errorMessage: DSML_ERROR } });
});
