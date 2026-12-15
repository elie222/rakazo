import { describe, expect, it, vi } from "vitest";
import { fileMediaReads } from "./file-media.js";
import { openLocalMedia } from "./local-video.js";

const data = Buffer.from("synthetic");
function fixture() {
  const signal = new AbortController().signal;
  const read = vi.fn(async () => ({
    frames: [{ timestamp_seconds: 3, image_url: "data:image/jpeg;base64,/9j/2Q==" }],
    audio: { start_seconds: 3, audio_url: "data:audio/wav;base64,UkZGRg==" },
  }));
  const open = vi.fn(async () => ({
    metadata: { duration_seconds: 90, width: 1280, height: 720, source_fps: 24, has_audio: true },
    read,
  }));
  const files = fileMediaReads(signal, open);
  return { files, open, read };
}

describe("turn-scoped native file parts", () => {
  it("pairs a sampled interval with only the matching tool receipt and does not mutate history", async () => {
    const { files, read } = fixture();
    files.constrain(6000, 1);
    const result = await files.read("call_a|fc_1", { start_seconds: 3 }, data, "video/mp4");
    expect(result).toMatchObject({ frames: 1, audio: true, next_seconds: 33 });
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ frames: { fps: 1 / 30, size: { width: 768, height: 432 } } }),
      expect.anything(),
    );
    const call = { type: "function_call", name: "read_file", call_id: "call_a" };
    const output = {
      type: "function_call_output",
      call_id: "call_a",
      output: JSON.stringify(result),
    };
    const turn = [call, output];
    const replay = files.inject(turn, 6000, 1);
    expect(replay.slots).toBe(0);
    expect(replay.messages[1]).toMatchObject({
      output: [
        { type: "input_text" },
        { text: "3 s" },
        { type: "input_image" },
        { type: "input_audio" },
      ],
    });
    expect(files.inject(turn, 6000, 1)).toEqual(replay);
    for (const bad of [
      [output],
      [call, output, output],
      [{ ...call, name: "shell" }, output],
      [call, { ...output, output: "trimmed" }],
      [call, { ...output, output: output.output.replace("media_ref", "unrelated") }],
      [{ ...call, id: "fc_other" }, output],
    ])
      expect(files.inject(bad, 6000, 1).messages).toEqual(bad);
    expect(fixture().files.inject(turn, 6000, 1).messages).toEqual(turn);
    expect(JSON.stringify(files.inject(turn, 6000, 0))).not.toContain("base64");
    expect(files.inject(turn, 0, 1).messages[1]).toMatchObject({
      output: expect.stringContaining("Media omitted"),
    });
    expect(JSON.stringify(turn)).not.toContain("base64");
  });
  it("samples fewer frames in a small window and recovers slots after pruning", async () => {
    const { files, read } = fixture();
    files.constrain(5333, 0);
    expect(await files.read("blocked", { media_mode: "frames" }, data, "video/mp4")).toHaveProperty(
      "error",
    );
    expect(read).not.toHaveBeenCalled();
    files.constrain(5333, Infinity);
    expect(await files.read("next", {}, data, "video/mp4")).toMatchObject({
      audio: true,
      frames: 1,
    });
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ frames: expect.objectContaining({ fps: 1 / 30 }) }),
      expect.anything(),
    );
  });
  it("shortens a media interval when audio and one frame share a small token budget", async () => {
    const { files, read } = fixture();
    files.constrain(4000, 2);
    expect(await files.read("bounded", {}, data, "video/mp4")).toMatchObject({
      frames: 1,
      end_seconds: 20,
      next_seconds: 20,
    });
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ end_seconds: 20 }),
      expect.anything(),
    );
  });
  it("rejects invalid ranges before decode and shares limits with direct clips", async () => {
    const { files, open } = fixture();
    for (const args of [
      { start_seconds: -1 },
      { end_seconds: 61 },
      { start_seconds: NaN },
      { start_seconds: 1, end_seconds: 1 },
      { media_mode: "other" },
    ])
      expect(await files.read("call", args, data, "video/mp4")).toHaveProperty("error");
    expect(open).not.toHaveBeenCalled();
    files.limits.callsLeft = 1;
    files.limits.remaining = 1;
    expect(await files.read("call", {}, data, "video/mp4")).toHaveProperty("error");
    expect(await files.read("next", {}, data, "video/mp4")).toHaveProperty("error");
    expect(open).toHaveBeenCalledTimes(1);
    expect(files.pending).toBe(false);
  });
});

describe("audio demuxing", () => {
  it("forces a local demuxer in the existing sandbox and emits mono PCM as a WAV, ignoring cover art", async () => {
    const launch = vi.fn((helper: string, [path, binary, ...args]: string[]) => {
      expect(helper).toBe("/usr/local/bin/rakazo-media");
      let stdout = Buffer.alloc(0);
      if (args[0] !== "-version") {
        expect(args).toContain(path);
        expect(args[args.indexOf("-protocol_whitelist") + 1]).toBe("file");
        expect(args[args.indexOf("-f") + 1]).toBe("mp3");
        if (binary === "/usr/bin/ffprobe")
          stdout = Buffer.from(
            JSON.stringify({
              format: { duration: "1" },
              streams: [{ codec_type: "video" }, { codec_type: "audio" }],
            }),
          );
        else {
          expect(args).toContain("0:a:0");
          expect(args).toContain("24000");
          stdout = Buffer.alloc(48000);
        }
      }
      return Object.assign(Promise.resolve({ stdout }), { child: { kill: vi.fn() } });
    });
    await expect(
      openLocalMedia(data, "application/octet-stream", undefined, launch),
    ).rejects.toThrow();
    expect(launch).not.toHaveBeenCalled();
    const source = await openLocalMedia(data, "audio/mpeg", undefined, launch);
    expect(source.metadata.width).toBe(0);
    const result = await source.read({ start_seconds: 0, end_seconds: 1, modalities: ["audio"] });
    expect(result.frames).toBeUndefined();
    expect(result.audio?.audio_url).toMatch(/^data:audio\/wav;base64,UklGR/);
    expect(launch).toHaveBeenCalledTimes(3);
  });
});
