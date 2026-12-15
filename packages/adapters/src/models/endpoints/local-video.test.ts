import { existsSync } from "node:fs";
import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import { openLocalVideo } from "./local-video.js";

const command = vi.fn<(file: string, args: string[]) => Promise<Buffer>>();
const kill = vi.fn();
const launch = (file: string, args: string[]) =>
  Object.assign(
    command(file, args).then((stdout) => ({ stdout })),
    { child: { kill } },
  );

const tail = {
  start_seconds: 1,
  end_seconds: 2,
  modalities: ["frames", "audio"],
  frames: { fps: 1 },
};
const data = Buffer.from("clip");

function fixture(
  audio: (path: string) => Promise<Buffer>,
  jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
) {
  command.mockImplementation(async (helper, [staged, file, ...args]) => {
    expect(helper).toBe("/usr/local/bin/rakazo-media");
    if (file === "/usr/bin/ffprobe") {
      expect(staged).toBe(args.at(-1));
      return Buffer.from(
        JSON.stringify({
          format: { duration: "2" },
          streams: [
            { codec_type: "video", width: 32, height: 32, avg_frame_rate: "2/1" },
            { codec_type: "audio", duration: "0.25" },
          ],
        }),
      );
    }
    expect(file).toBe("/usr/bin/ffmpeg");
    if (args.includes("-version")) return Buffer.alloc(0);
    expect(args[args.indexOf("-filter_threads") + 1]).toBe("1");
    expect(staged).toBe(args[args.indexOf("-i") + 1]);
    if (args.includes("mjpeg")) return jpeg;
    const path = args[args.indexOf("-i") + 1];
    if (!path) throw new Error("Missing clip path");
    return audio(path);
  });
  return openLocalVideo(data, undefined, launch);
}

describe("local video reads", () => {
  it("never retries a rejected probe with an unconfined decoder", async () => {
    command.mockClear().mockRejectedValueOnce(new Error("sandbox unavailable"));
    await expect(openLocalVideo(data, undefined, launch)).rejects.toThrow("sandbox unavailable");
    expect(command).toHaveBeenCalledTimes(1);
    expect(command.mock.calls[0]?.[0]).toBe("/usr/local/bin/rakazo-media");
  });

  it("keeps complete frames and audio when the container outlasts the video track", async () => {
    const video = await fixture(async () => Buffer.alloc(48000));
    const result = await video.read({ ...tail, frames: { fps: 2 } });
    expect(result.frames).toMatchObject([{ timestamp_seconds: 1 }]);
    expect(result.audio?.start_seconds).toBe(1);
    expect(command.mock.calls.at(-1)?.[1]).toContain("aresample=24000:async=1:first_pts=0");
  });

  it.each([{ bytes: [] }, { bytes: [0xff, 0xd8, 0xff, 0xd9, 0xff, 0xd8] }])(
    "rejects an empty frame stream or truncated last JPEG (%#)",
    async ({ bytes }) => {
      const video = await fixture(async () => Buffer.alloc(48000), Buffer.from(bytes));
      await expect(video.read({ ...tail, frames: { fps: 2 } })).rejects.toThrow(
        "Unsupported video read",
      );
    },
  );

  it.each([0, 598])(
    "keeps frames but not an audio-only result with %i PCM bytes",
    async (bytes) => {
      const video = await fixture(async () => Buffer.alloc(bytes));
      const result = await video.read(tail);
      expect(result.frames).toMatchObject([{ timestamp_seconds: 1 }]);
      expect(result.audio).toBeUndefined();
      await expect(video.read({ ...tail, modalities: ["audio"] })).rejects.toThrow(
        "Unsupported video read",
      );
    },
  );

  it("holds the shared decoder slot and staged input until an aborted child exits", async () => {
    const started = deferred<string>();
    const exited = deferred<Buffer>();
    const video = await fixture((path) => {
      started.resolve(path);
      return exited.promise;
    });
    const controller = new AbortController();
    const read = video.read(tail, controller.signal);
    const path = await started.promise;
    controller.abort(new Error("turn stopped"));
    expect(kill).toHaveBeenCalledWith("SIGKILL");
    const probe = openLocalVideo(data, undefined, launch);
    await expect(openLocalVideo(data, undefined, launch)).rejects.toThrow("Video decoder busy");
    await probe;
    expect(existsSync(path)).toBe(true);
    exited.reject(new Error("killed"));
    await expect(read).rejects.toThrow("turn stopped");
    expect(existsSync(path)).toBe(false);
    await Promise.all([
      openLocalVideo(data, undefined, launch),
      openLocalVideo(data, undefined, launch),
    ]);
  });
});
