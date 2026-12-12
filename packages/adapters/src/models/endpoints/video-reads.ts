import type { AssistantMessageEvent, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { isRecord } from "@rakazo/core";
import type { openLocalVideo } from "./local-video.js";
import { SEGMENT_TOOL, VIDEO_READ_UNAVAILABLE, videoAttachment } from "./video-reads.prompt.js";

type Video = Awaited<ReturnType<typeof openLocalVideo>>;
export type StartStream = (options: SimpleStreamOptions) => AssistantMessageEventStream;

// A compatible Responses server may accept images and audio in ordinary function results
// without implementing the separate video_read protocol. Never try both for the same clip.
async function segment(video: Video, args: unknown, signal?: AbortSignal) {
  if (typeof args !== "string" || args.length > 512) throw new Error("Invalid video arguments");
  const range: unknown = JSON.parse(args);
  if (!isRecord(range) || Object.keys(range).length !== 2) throw new Error("Invalid video range");
  const { start_seconds, end_seconds } = range;
  if (
    typeof start_seconds !== "number" ||
    typeof end_seconds !== "number" ||
    !Number.isFinite(end_seconds) ||
    start_seconds < 0 ||
    end_seconds <= start_seconds ||
    end_seconds - start_seconds > 60
  )
    throw new Error("Invalid video interval");
  const { width, height } = video.metadata;
  const scale = Math.min(1, 768 / Math.max(width, height));
  const clip = await video.read(
    {
      start_seconds,
      end_seconds,
      modalities: ["frames", "audio"],
      frames: {
        fps: Math.min(2, 16 / (end_seconds - start_seconds)),
        size: {
          width: Math.max(1, Math.round(width * scale)),
          height: Math.max(1, Math.round(height * scale)),
        },
      },
    },
    signal,
  );
  const parts: Record<string, unknown>[] = [];
  for (const frame of clip.frames ?? []) {
    parts.push(
      { type: "input_text", text: `${frame.timestamp_seconds} s` },
      { type: "input_image", image_url: frame.image_url },
    );
  }
  if (clip.audio) parts.push({ type: "input_audio", audio_url: clip.audio.audio_url });
  return parts;
}

/** Stateless continuation state belongs to this turn, not the agent history or a fallback model. */
export function videoReads(video: Video, mode: "native" | "function" = "native") {
  const compatible = mode === "function";
  const id = crypto.randomUUID();
  const replay: unknown[] = [];
  let remaining = 12 * 1024 * 1024;
  let callsLeft = 8;
  return {
    tool: compatible ? SEGMENT_TOOL : { type: "video_read", execution: "client" },
    reference: compatible
      ? {
          type: "input_text",
          text: videoAttachment(video.metadata.duration_seconds, video.metadata.has_audio),
        }
      : { type: "input_video_reference", execution: "client", video_id: id },
    replay,
    async respond(output: unknown[], signal?: AbortSignal) {
      const calls = output
        .filter(isRecord)
        .filter((item) =>
          compatible
            ? item.type === "function_call" && item.name === SEGMENT_TOOL.name
            : item.execution === "client" &&
              (item.type === "video_metadata_call" ||
                (item.type === "video_read_call" && item.status === "completed")),
        );
      if (!calls.length) return false;
      if (
        calls.length > callsLeft ||
        output.some(
          (item) => isRecord(item) && item.type === "function_call" && !calls.includes(item),
        )
      )
        throw new Error("Unsupported video call sequence");
      const results = [];
      for (const call of calls) {
        signal?.throwIfAborted();
        if (
          (!compatible && call.video_id !== id) ||
          typeof call.call_id !== "string" ||
          !call.call_id
        )
          throw new Error("Invalid video reference");
        callsLeft--;
        const base = { execution: "client", call_id: call.call_id };
        if (call.type === "video_metadata_call") {
          results.push({ ...base, type: "video_metadata_call_output", output: video.metadata });
          continue;
        }
        let media: unknown = VIDEO_READ_UNAVAILABLE;
        try {
          const clip = compatible
            ? await segment(video, call.arguments, signal)
            : await video.read(call, signal);
          const size = Buffer.byteLength(JSON.stringify(clip));
          if (size <= remaining) {
            remaining -= size;
            media = clip;
          }
        } catch {
          signal?.throwIfAborted();
        }
        results.push(
          compatible
            ? { type: "function_call_output", call_id: call.call_id, output: media }
            : {
                ...base,
                type: "video_read_call_output",
                status: "completed",
                output: media,
              },
        );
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
