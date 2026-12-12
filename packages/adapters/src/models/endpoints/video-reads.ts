import type { AssistantMessageEvent, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { isRecord } from "@rakazo/core";
import type { openLocalVideo } from "./local-video.js";
import { VIDEO_READ_UNAVAILABLE } from "./video-reads.prompt.js";

type Video = Awaited<ReturnType<typeof openLocalVideo>>;
export type StartStream = (options: SimpleStreamOptions) => AssistantMessageEventStream;

/** Stateless continuation state belongs to this turn, not the agent history or a fallback model. */
export function videoReads(video: Video) {
  const id = crypto.randomUUID();
  const replay: unknown[] = [];
  let remaining = 12 * 1024 * 1024;
  let callsLeft = 8;
  return {
    reference: { type: "input_video_reference", execution: "client", video_id: id },
    replay,
    async respond(output: unknown[], signal?: AbortSignal) {
      const calls = output
        .filter(isRecord)
        .filter(
          (item) =>
            item.execution === "client" &&
            (item.type === "video_metadata_call" ||
              (item.type === "video_read_call" && item.status === "completed")),
        );
      if (!calls.length) return false;
      if (
        calls.length > callsLeft ||
        output.some((item) => isRecord(item) && item.type === "function_call")
      )
        throw new Error("Unsupported video call sequence");
      const results = [];
      for (const call of calls) {
        signal?.throwIfAborted();
        if (call.video_id !== id || typeof call.call_id !== "string" || !call.call_id)
          throw new Error("Invalid video reference");
        callsLeft--;
        const base = { execution: "client", call_id: call.call_id };
        if (call.type === "video_metadata_call") {
          results.push({ ...base, type: "video_metadata_call_output", output: video.metadata });
          continue;
        }
        let media: unknown = VIDEO_READ_UNAVAILABLE;
        try {
          const clip = await video.read(call, signal);
          const size = Buffer.byteLength(JSON.stringify(clip));
          if (size <= remaining) {
            remaining -= size;
            media = clip;
          }
        } catch {
          signal?.throwIfAborted();
        }
        results.push({
          ...base,
          type: "video_read_call_output",
          status: "completed",
          output: media,
        });
      }
      // Include encrypted reasoning and the original calls (including compression) in order.
      replay.push(...output, ...results);
      return true;
    },
  };
}

/** Each round goes through the normal transport, reservation and usage observer. Pi only sees the final answer. */
export function streamVideoReads(
  options: SimpleStreamOptions,
  start: StartStream,
  current: () => ReturnType<typeof videoReads> | undefined,
) {
  let output: unknown[] = [];
  const send = () =>
    start({
      ...options,
      async onProviderStreamEvent(event, model) {
        await options.onProviderStreamEvent?.(event, model);
        if (
          isRecord(event) &&
          event.type === "response.completed" &&
          isRecord(event.response) &&
          Array.isArray(event.response.output)
        )
          output = event.response.output;
      },
    });
  let stream = send();
  class VideoStream extends AssistantMessageEventStream {
    override async *[Symbol.asyncIterator](): AsyncGenerator<AssistantMessageEvent> {
      for (;;) {
        const pending: AssistantMessageEvent[] = [];
        for await (const event of stream) {
          if (!current()) yield event;
          else pending.push(event);
        }
        const reads = current();
        if (!reads) return;
        if (pending.at(-1)?.type !== "done" || !(await reads.respond(output, options.signal))) {
          yield* pending;
          return;
        }
        options.signal?.throwIfAborted();
        output = [];
        stream = send();
      }
    }
    override result() {
      return stream.result();
    }
  }
  return new VideoStream();
}
