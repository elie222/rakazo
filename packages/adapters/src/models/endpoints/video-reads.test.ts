import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { describe, expect, it, vi } from "vitest";
import { streamVideoReads, videoReads } from "./video-reads.js";

const metadata = { duration_seconds: 3, width: 320, height: 240, source_fps: 24, has_audio: true };
const clip = { audio: { start_seconds: 0, audio_url: "data:audio/wav;base64,AAAA" } };
function fixture() {
  const read = vi.fn(async () => clip);
  const reads = videoReads({ metadata, read });
  const call = {
    type: "video_read_call",
    execution: "client",
    status: "completed",
    video_id: reads.reference.video_id,
    call_id: "clip",
    compression: 0.05,
  };
  return { read, reads, call };
}

describe("client video reads", () => {
  it("continues each provider round, replaying metadata, encrypted reasoning and calls in order", async () => {
    const { reads, call } = fixture();
    const meta = {
      type: "video_metadata_call",
      execution: "client",
      video_id: call.video_id,
      call_id: "probe",
    };
    const reasoning = { type: "reasoning", encrypted_content: "fixture" };
    const rounds = [[meta], [reasoning, call], []];
    const timer = { ping: vi.fn(), pause: vi.fn() };
    const stream = streamVideoReads(
      {},
      (options) => {
        const upstream = createAssistantMessageEventStream();
        const output = rounds.shift();
        if (!output) throw new Error("Unexpected continuation");
        const message: AssistantMessage = {
          api: "openai-responses",
          provider: "openai",
          model: "fixture",
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          role: "assistant",
          content: [],
          stopReason: "stop",
          timestamp: 0,
          responseId: String(rounds.length),
        };
        void Promise.resolve(
          options.onProviderStreamEvent?.(
            { type: "response.completed", response: { output } },
            {} as Model<Api>,
          ),
        ).then(() => {
          upstream.push({ type: "done", reason: "stop", message });
          upstream.end(message);
        });
        return upstream;
      },
      () => reads,
      timer,
    );
    const events = [];
    for await (const event of stream) events.push(event);
    expect(timer.ping).toHaveBeenCalled();
    expect(timer.pause).toHaveBeenCalledTimes(3);
    expect(events).toMatchObject([{ type: "done", message: { responseId: "0" } }]);
    expect(reads.replay).toEqual([
      meta,
      {
        type: "video_metadata_call_output",
        execution: "client",
        call_id: "probe",
        output: metadata,
      },
      reasoning,
      call,
      {
        type: "video_read_call_output",
        execution: "client",
        status: "completed",
        call_id: "clip",
        output: clip,
      },
    ]);
  });
  it("does not send private errors or let a provider choose a different file", async () => {
    const { reads, call, read } = fixture();
    await expect(reads.respond([{ ...call, video_id: "another-turn" }])).resolves.toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(reads.replay).toEqual([]);
    expect(reads.tool).toBeUndefined();
  });
  it("keeps valid reads when the same batch contains invalid references or missing IDs", async () => {
    const { reads, call, read } = fixture();
    await reads.respond([
      call,
      { ...call, video_id: "other", call_id: "bad" },
      { ...call, call_id: "" },
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(reads.replay).toEqual([call, expect.objectContaining({ output: clip })]);
  });
  it("keeps decoder errors out of the replay", async () => {
    const { reads, call, read } = fixture();
    read.mockRejectedValueOnce(new Error("private decoder details"));
    await reads.respond([call]);
    expect(reads.replay.at(-1)).toMatchObject({
      call_id: "clip",
      status: "completed",
      output: expect.any(String),
    });
    expect(JSON.stringify(reads.replay)).not.toContain("private decoder details");
  });
  it("replays reads after the tool output and steering that triggered each round", async () => {
    const { reads, call } = fixture();
    reads.insert(["history", "prompt"], 1, 9000);
    await reads.respond([call]);
    reads.insert(["prompt", "result", "steer"], 0, 9000);
    const next = { ...call, call_id: "second" };
    await reads.respond([next]);
    const input: unknown[] = ["prompt", "result", "steer", "next tool"];
    reads.insert(input, 0, 9000);
    expect(input).toEqual([
      "prompt",
      call,
      expect.objectContaining({ call_id: "clip" }),
      "result",
      "steer",
      next,
      expect.objectContaining({ call_id: "second" }),
      "next tool",
    ]);
  });
  it("withdraws the tool and answers excess calls without decoding them", async () => {
    const { reads, call, read } = fixture();
    await reads.respond(Array.from({ length: 9 }, (_, i) => ({ ...call, call_id: `c${i}` })));
    expect(read).toHaveBeenCalledTimes(8);
    expect(reads.tool).toBeUndefined();
    expect(reads.replay.at(-1)).toMatchObject({ call_id: "c8", output: expect.any(String) });
    expect(await reads.respond([])).toBe(false);
  });
  it("does not replay an oversized response even when the media is omitted", async () => {
    const { reads, call, read } = fixture();
    reads.insert(["prompt"], 0, 1024);
    expect(
      await reads.respond([{ type: "reasoning", encrypted_content: "x".repeat(1200) }, call]),
    ).toBe(true);
    expect(reads.replay).toEqual([]);
    expect(reads.tool).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });
  it("stops before decoding a cancelled or excessive batch", async () => {
    const { reads, read, call } = fixture();
    await expect(reads.respond([call], AbortSignal.abort())).rejects.toThrow();
    await expect(reads.respond(Array(65).fill(call))).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(reads.replay).toEqual([]);
  });
});

describe("local video on compatible Responses servers", () => {
  const call = {
    type: "function_call",
    name: "read_attachment_segment",
    call_id: "segment",
    arguments: JSON.stringify({ start_seconds: 1, end_seconds: 3 }),
  };
  it("only handles its own calls and returns timestamped images and sound in one result", async () => {
    const read = vi.fn(async () => ({
      ...clip,
      frames: [{ timestamp_seconds: 1, image_url: "data:image/jpeg;base64,AAAA" }],
    }));
    const reads = videoReads({ metadata, read }, "function");
    expect(reads.tool).toMatchObject({ type: "function", name: call.name });
    expect(reads.reference.type).toBe("input_text");
    const other = { ...call, name: "another_tool" };
    expect(await reads.respond([other])).toBe(false);
    expect(await reads.respond([call, other])).toBe(false);
    expect(read).not.toHaveBeenCalled();
    await reads.respond([call]);
    expect(read).toHaveBeenCalledWith(
      {
        start_seconds: 1,
        end_seconds: 3,
        modalities: ["frames", "audio"],
        frames: { fps: 2, size: { width: 320, height: 240 } },
      },
      undefined,
    );
    expect(reads.replay).toEqual([
      call,
      {
        type: "function_call_output",
        call_id: "segment",
        output: [
          { type: "input_text", text: "1 s" },
          { type: "input_image", image_url: "data:image/jpeg;base64,AAAA" },
          { type: "input_audio", audio_url: clip.audio.audio_url },
        ],
      },
    ]);
  });
  it("shares image slots across reads and never replays above a reduced limit", async () => {
    const read = vi.fn(async () => ({
      frames: [{ timestamp_seconds: 1, image_url: "data:image/jpeg;base64,AAAA" }],
    }));
    const reads = videoReads({ metadata: { ...metadata, has_audio: false }, read }, "function");
    reads.insert(["prompt"], 0, 9000, 1);
    await reads.respond([call]);
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ frames: expect.objectContaining({ fps: 0.5 }) }),
      undefined,
    );
    await reads.respond([{ ...call, call_id: "second" }]);
    expect(read).toHaveBeenCalledTimes(1);
    const input = ["prompt"];
    expect(reads.insert(input, 0, 9000, 0)).toBe(false);
    expect(reads.insert(input, 0, 50, 1)).toBe(false);
    expect(input).toEqual(["prompt"]);
  });
  it("passes only the ordinary tool to Pi on a mixed round", async () => {
    const read = vi.fn(async () => clip);
    const reads = videoReads({ metadata, read }, "function");
    const ordinary = { ...call, name: "weather", call_id: "ordinary" };
    const message = {
      role: "assistant",
      stopReason: "toolUse",
      content: [call, ordinary].map((c) => ({
        type: "toolCall",
        id: c.call_id,
        name: c.name,
        arguments: {},
      })),
    } as AssistantMessage;
    const stream = streamVideoReads(
      {},
      (options) => {
        const upstream = createAssistantMessageEventStream();
        void Promise.resolve(
          options.onProviderStreamEvent?.(
            { type: "response.completed", response: { output: [call, ordinary] } },
            {} as Model<Api>,
          ),
        ).then(() => {
          upstream.push({ type: "start", partial: message });
          for (const contentIndex of [0, 1])
            upstream.push({ type: "toolcall_start", contentIndex, partial: message });
          upstream.push({ type: "done", reason: "toolUse", message });
          upstream.end(message);
        });
        return upstream;
      },
      () => reads,
    );
    const events = [];
    for await (const event of stream) events.push(event);
    expect(events).toMatchObject([
      { type: "start" },
      { type: "toolcall_start", contentIndex: 0 },
      { type: "done" },
    ]);
    expect(JSON.stringify(events)).not.toContain(call.name);
    expect((await stream.result()).content).toEqual([message.content[1]]);
    expect(read).not.toHaveBeenCalled();
  });
  it("does not accept a file selector or an unbounded segment, even without schema validation", async () => {
    const read = vi.fn(async () => clip);
    const reads = videoReads({ metadata, read }, "function");
    for (const args of [
      "{",
      '{"start_seconds":0,"end_seconds":1,"path":"other"}',
      '{"start_seconds":0,"end_seconds":61}',
      '{"start_seconds":2,"end_seconds":1}',
    ]) {
      await reads.respond([{ ...call, arguments: args }]);
      expect(reads.replay.at(-1)).toMatchObject({
        type: "function_call_output",
        output: expect.any(String),
      });
    }
    expect(read).not.toHaveBeenCalled();
  });
});
