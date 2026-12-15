import type {
  AssistantMessage,
  AssistantMessageEvent,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { isRecord } from "@rakazo/core";
import type { openLocalVideo } from "./local-video.js";
import { SEGMENT_TOOL, VIDEO_READ_UNAVAILABLE, videoAttachment } from "./video-reads.prompt.js";

type Video = Awaited<ReturnType<typeof openLocalVideo>>;
export type RoundTimer = { ping(): void; pause(): void };
export type StartStream = (options: SimpleStreamOptions) => AssistantMessageEventStream;

// A compatible Responses server may accept images and audio in ordinary function results
// without implementing the separate video_read protocol. Never try both for the same clip.
async function segment(video: Video, args: unknown, slots: number, signal?: AbortSignal) {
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
  return sampleSegment(video, start_seconds, end_seconds, slots, true, signal);
}

export async function sampleSegment(
  video: Video,
  start_seconds: number,
  end_seconds: number,
  slots: number,
  audio: boolean,
  signal?: AbortSignal,
) {
  if (!slots && !(audio && video.metadata.has_audio)) throw new Error("No media available");
  const { width, height } = video.metadata;
  const scale = Math.min(1, 768 / Math.max(width, height));
  const clip = await video.read(
    {
      start_seconds,
      end_seconds,
      modalities: [...(slots ? ["frames"] : []), ...(audio ? ["audio"] : [])],
      frames: {
        fps: Math.min(2, Math.min(slots, 16) / (end_seconds - start_seconds)),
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
export function segmentLimits() {
  return { remaining: 12 * 1024 * 1024, callsLeft: 8 };
}

export function videoReads(
  video: Video,
  mode: "native" | "function" = "native",
  limits = segmentLimits(),
) {
  const compatible = mode === "function";
  const id = crypto.randomUUID();
  const replay: unknown[] = [];
  const batches: { after: number; items: unknown[] }[] = [];
  let after = 0;
  let tokens = 65536;
  let spent = 0;
  let images = 0;
  let slots = Infinity;
  return {
    get usage() {
      return { tokens: spent, images };
    },
    get tool() {
      if (!limits.callsLeft || tokens < 512) return undefined;
      return compatible ? SEGMENT_TOOL : { type: "video_read", execution: "client" };
    },
    // Offsets from the attachment prompt survive trimming of older history.
    // Insert newest first so earlier rounds at the same offset stay first.
    insert(input: unknown[], promptIndex: number, budget: number, imageSlots = Infinity) {
      if (images > imageSlots || spent > budget) return false;
      slots = imageSlots - images;
      tokens = Math.min(65536, budget) - spent;
      after = input.length - promptIndex;
      for (const batch of batches.toReversed()) {
        if (batch.after <= after) input.splice(promptIndex + batch.after, 0, ...batch.items);
      }
      return true;
    },
    reference: compatible
      ? {
          type: "input_text",
          text: videoAttachment(video.metadata.duration_seconds, video.metadata.has_audio),
        }
      : { type: "input_video_reference", execution: "client", video_id: id },
    replay,
    async respond(output: unknown[], signal?: AbortSignal) {
      const requested = output
        .filter(isRecord)
        .filter((item) =>
          compatible
            ? item.type === "function_call" && item.name === SEGMENT_TOOL.name
            : item.execution === "client" &&
              (item.type === "video_metadata_call" ||
                (item.type === "video_read_call" && item.status === "completed")),
        );
      if (!requested.length) return false;
      // Non-conforming servers can ignore parallel_tool_calls:false. Let Pi
      // run its tools first; don't consume or replay unrelated calls here.
      if (
        output.some(
          (item) => isRecord(item) && item.type === "function_call" && !requested.includes(item),
        )
      )
        return false;
      if (!limits.callsLeft || requested.length > 64) throw new Error("Unexpected video calls");
      signal?.throwIfAborted();
      // Never replay an unpairable call or decode a different attachment.
      const calls = requested.filter(
        (call) =>
          (compatible || call.video_id === id) &&
          typeof call.call_id === "string" &&
          call.call_id.trim() &&
          requested.filter((other) => other.call_id === call.call_id).length === 1,
      );
      if (!calls.length) {
        limits.callsLeft = 0;
        return true;
      }
      const validOutput = output.filter(
        (item) => !isRecord(item) || !requested.includes(item) || calls.includes(item),
      );
      // The calls, encrypted reasoning, echoed IDs and even failure results cost
      // context. If they cannot fit, withdraw the tool and retry without this batch.
      const overhead =
        Buffer.byteLength(JSON.stringify(validOutput)) +
        calls.reduce(
          (sum, call) => sum + 512 + Buffer.byteLength(JSON.stringify(call.call_id) ?? ""),
          0,
        );
      if (overhead > tokens) {
        limits.callsLeft = 0;
        return true;
      }
      tokens -= overhead;
      spent += overhead;
      const results = [];
      for (const call of calls) {
        signal?.throwIfAborted();
        const available = limits.callsLeft > 0 && tokens > 0;
        limits.callsLeft = Math.max(0, limits.callsLeft - 1);
        const base = { execution: "client", call_id: call.call_id };
        if (call.type === "video_metadata_call") {
          results.push({ ...base, type: "video_metadata_call_output", output: video.metadata });
          continue;
        }
        let media: unknown = VIDEO_READ_UNAVAILABLE;
        if (available)
          try {
            const clip = compatible
              ? await segment(video, call.arguments, slots, signal)
              : await video.read(call, signal);
            const size = Buffer.byteLength(JSON.stringify(clip));
            // Account for decoded frames even when a solid-color JPEG is tiny.
            const frames = Array.isArray(clip)
              ? clip.filter((p) => p.type === "input_image").length
              : (clip.frames?.length ?? 0);
            const estimate = frames * (compatible ? 1024 : 2048) + Math.ceil(size / 512);
            if (frames <= slots && size <= limits.remaining && estimate <= tokens) {
              slots -= frames;
              images += frames;
              spent += estimate;
              tokens -= estimate;
              limits.remaining -= size;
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
      const items = [...validOutput, ...results];
      batches.push({ after, items });
      replay.push(...items);
      return true;
    },
  };
}

// Pi must never dispatch the private segment helper to an application tool.
function applicationEvents(events: AssistantMessageEvent[], message: AssistantMessage) {
  const indices = message.content.flatMap((part, index) =>
    part.type === "toolCall" && part.name === SEGMENT_TOOL.name ? [index] : [],
  );
  if (!indices.length) return events;
  const clean = (m: AssistantMessage) => ({
    ...m,
    content: m.content.filter((_, i) => !indices.includes(i)),
  });
  return events
    .filter((e) => !("contentIndex" in e && indices.includes(e.contentIndex)))
    .map((e) => {
      if (e.type === "done") return { ...e, message: clean(e.message) };
      if (e.type === "error") return e;
      if (e.type === "start") return { ...e, partial: clean(e.partial) };
      return {
        ...e,
        partial: clean(e.partial),
        contentIndex: e.contentIndex - indices.filter((i) => i < e.contentIndex).length,
      };
    });
}

/** Each round goes through the normal transport, reservation and usage observer. Pi only sees the final answer. */
export function streamVideoReads(
  options: SimpleStreamOptions,
  start: StartStream,
  current: () => ReturnType<typeof videoReads> | undefined,
  timer?: RoundTimer,
) {
  let output: unknown[] = [];
  const send = () =>
    start({
      ...options,
      async onProviderStreamEvent(event, model) {
        if (current()) timer?.ping();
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
  let final: AssistantMessage | undefined;
  class VideoStream extends AssistantMessageEventStream {
    override async *[Symbol.asyncIterator](): AsyncGenerator<AssistantMessageEvent> {
      for (;;) {
        const pending: AssistantMessageEvent[] = [];
        for await (const event of stream) {
          if (!current()) yield event;
          else {
            timer?.ping();
            pending.push(event);
          }
        }
        const reads = current();
        if (!reads) return;
        timer?.pause();
        const last = pending.at(-1);
        if (last?.type !== "done") {
          yield* pending;
          return;
        }
        if (!(await reads.respond(output, options.signal))) {
          const visible =
            reads.reference.type === "input_text"
              ? applicationEvents(pending, last.message)
              : pending;
          const end = visible.at(-1);
          if (end?.type === "done") final = end.message;
          yield* visible;
          return;
        }
        options.signal?.throwIfAborted();
        output = [];
        stream = send();
      }
    }
    override result() {
      return final ? Promise.resolve(final) : stream.result();
    }
  }
  return new VideoStream();
}
