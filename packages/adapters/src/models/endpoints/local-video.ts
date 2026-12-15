import type { ExecFileOptionsWithBufferEncoding } from "node:child_process";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { isRecord } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { createStagingDirectory } from "../../storage/home.js";
import { pcmToWav } from "../../voice/pcm-wav.js";

const run = promisify(execFile);
function inputOptions(mime: string) {
  const format = new Map([
    ["audio/wav", "wav"],
    ["audio/mpeg", "mp3"],
    ["audio/ogg", "ogg"],
    ["audio/mp4", "mov"],
    ["video/mp4", "mov"],
    ["video/quicktime", "mov"],
    ["video/3gpp", "mov"],
  ]).get(mime);
  check(format);
  return [
    "-v",
    "error",
    "-max_alloc",
    "67108864",
    "-protocol_whitelist",
    "file",
    "-f",
    format,
    ...(format === "mov" ? ["-enable_drefs", "0"] : []),
    "-max_pixels",
    "8388608",
    "-threads",
    "1",
  ];
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Unsupported video read");
}

function dimension(value: unknown, minimum = 1): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= 8192;
}

// Per worker, fail fast rather than queue untrusted attachments behind other turns.
const maxDecoders = 2;
let activeDecoders = 0;

/** A private, seekable copy for one operation. Neither the sender nor the model supplies a path. */
async function withClip<T>(
  data: Uint8Array,
  signal: AbortSignal | undefined,
  use: (path: string) => Promise<T>,
) {
  signal?.throwIfAborted();
  if (activeDecoders >= maxDecoders) throw new Error("Video decoder busy");
  activeDecoders++;
  let dir: Awaited<ReturnType<typeof createStagingDirectory>> | undefined;
  try {
    dir = await createStagingDirectory();
    const path = join(dir.path, "input.mp4");
    await writeFile(path, data, { mode: 0o600, signal });
    return await use(path);
  } finally {
    activeDecoders--;
    await dir?.remove();
  }
}

function metadata(bytes: Buffer, audioOnly: boolean) {
  const info: unknown = JSON.parse(bytes.toString());
  check(isRecord(info) && isRecord(info.format) && Array.isArray(info.streams));
  const streams = info.streams.filter(isRecord);
  const duration_seconds = Number(info.format.duration);
  check(duration_seconds > 0 && duration_seconds <= 3600);
  const has_audio = streams.some((s) => s.codec_type === "audio");
  // Ignore attached cover art: an audio file must never produce frames.
  if (audioOnly) {
    check(has_audio);
    return { duration_seconds, has_audio, width: 0, height: 0, source_fps: 0 };
  }
  const video = streams.find((s) => s.codec_type === "video");
  check(
    video &&
      dimension(video.width) &&
      dimension(video.height) &&
      typeof video.avg_frame_rate === "string",
  );
  const [n, d] = video.avg_frame_rate.split("/");
  const source_fps = Number(n) / Number(d);
  check(source_fps > 0 && Number.isFinite(source_fps));
  const rotated =
    Array.isArray(video.side_data_list) &&
    video.side_data_list.some((s) => isRecord(s) && Math.abs(Number(s.rotation)) === 90);
  return {
    duration_seconds,
    source_fps,
    width: rotated ? video.height : video.width,
    height: rotated ? video.width : video.height,
    has_audio,
  };
}

type Metadata = ReturnType<typeof metadata>;

function sampling(options: unknown, source: Metadata, duration: number) {
  check(isRecord(options));
  const { fps, crop, size } = options;
  check(typeof fps === "number" && fps >= 0.01 && fps <= 30);
  const count = Math.ceil(Number((duration * fps).toPrecision(12)));
  check(count > 0 && count <= 32);
  const filters = [`fps=${fps}:start_time=0:round=up`];
  if (crop != null) {
    check(isRecord(crop));
    const { width, height, x, y } = crop;
    check(
      dimension(width) &&
        dimension(height) &&
        dimension(x, 0) &&
        dimension(y, 0) &&
        x + width <= source.width &&
        y + height <= source.height,
    );
    filters.push(`crop=${width}:${height}:${x}:${y}:exact=1`);
  }
  if (size != null) {
    check(
      isRecord(size) &&
        dimension(size.width) &&
        dimension(size.height) &&
        size.width * size.height <= 2073600,
    );
    filters.push(`scale=${size.width}:${size.height}`);
  }
  return { fps, count, filter: filters.join(",") };
}

const jpegEnd = Buffer.from([0xff, 0xd9]);
function frames(bytes: Buffer, start: number, sample: ReturnType<typeof sampling>) {
  const result = [];
  let offset = 0;
  // Container duration may include padding beyond the last video frame. FFmpeg
  // limits the frame count but does not guarantee that many complete JPEGs.
  for (let i = 0; i < sample.count && offset < bytes.length; i++) {
    const end = bytes.indexOf(jpegEnd, offset);
    check(end > offset && bytes[offset] === 0xff && bytes[offset + 1] === 0xd8);
    result.push({
      timestamp_seconds: start + i / sample.fps,
      image_url: `data:image/jpeg;base64,${bytes.toString("base64", offset, end + 2)}`,
    });
    offset = end + 2;
  }
  check(result.length > 0 && offset === bytes.length);
  return result;
}

type Start = (
  tool: string,
  args: string[],
  options: ExecFileOptionsWithBufferEncoding,
) => Promise<{ stdout: Buffer }> & { child: { kill(signal: "SIGKILL"): unknown } };

async function execute(
  start: Start,
  path: string,
  tool: "ffprobe" | "ffmpeg",
  args: string[],
  signal?: AbortSignal,
  maxBuffer = 65536,
) {
  signal?.throwIfAborted();
  // No fallback to an unsandboxed binary if the helper or a kernel policy is missing.
  const task = start("/usr/local/bin/rakazo-media", [path, `/usr/bin/${tool}`, ...args], {
    env: {},
    encoding: "buffer",
    timeout: 10000,
    killSignal: "SIGKILL",
    windowsHide: true,
    maxBuffer,
  });
  // execFile's signal can reject before the child closes. Hold its slot and input until exit.
  const stop = () => task.child.kill("SIGKILL");
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const { stdout } = await task;
    signal?.throwIfAborted();
    return stdout;
  } catch (error) {
    signal?.throwIfAborted();
    if (isRecord(error) && [125, 126, "ENOENT", "EACCES"].some((code) => code === error.code)) {
      getLogger().warn("Media sandbox could not start", { tool, code: error.code });
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

export function openLocalVideo(data: Uint8Array, signal?: AbortSignal, launch: Start = run) {
  return openLocalMedia(data, "video/mp4", signal, launch);
}

/** Force a known demuxer; never allow external tracks or network protocols. */
export async function openLocalMedia(
  data: Uint8Array,
  mime: string,
  signal?: AbortSignal,
  launch: Start = run,
) {
  const input = inputOptions(mime);
  const info = await withClip(data, signal, async (path) => {
    const stdout = await execute(
      launch,
      path,
      "ffprobe",
      [
        ...input,
        "-show_entries",
        "stream=codec_type,width,height,avg_frame_rate:stream_side_data=rotation:format=duration",
        "-of",
        "json",
        path,
      ],
      signal,
    );
    const source = metadata(stdout, mime.startsWith("audio/"));
    await execute(launch, path, "ffmpeg", ["-version"], signal);
    return source;
  });
  return {
    metadata: info,
    async read(call: Record<string, unknown>, signal?: AbortSignal) {
      const { start_seconds: start, end_seconds: end, modalities } = call;
      check(
        typeof start === "number" && start >= 0 && typeof end === "number" && Number.isFinite(end),
      );
      const duration = Math.min(end, info.duration_seconds) - start;
      check(
        duration > 0 &&
          duration <= 60 &&
          Array.isArray(modalities) &&
          modalities.length > 0 &&
          modalities.every((m) => m === "frames" || m === "audio"),
      );
      check(info.width || !modalities.includes("frames"));
      const sample = modalities.includes("frames")
        ? sampling(call.frames, info, duration)
        : undefined;
      const audio = modalities.includes("audio") && info.has_audio;
      check(sample || audio);
      return withClip(data, signal, async (path) => {
        const decode = (args: string[]) =>
          execute(
            launch,
            path,
            "ffmpeg",
            [
              "-nostdin",
              ...input,
              "-filter_threads",
              "1",
              "-ss",
              start.toFixed(6),
              "-i",
              path,
              "-t",
              duration.toFixed(6),
              "-threads",
              "1",
              ...args,
              "pipe:1",
            ],
            signal,
            6 * 1024 * 1024,
          );
        const result: {
          frames?: ReturnType<typeof frames>;
          audio?: { start_seconds: number; audio_url: string };
        } = {};
        if (sample) {
          const bytes = await decode([
            "-map",
            "0:v:0",
            "-vf",
            sample.filter,
            "-frames:v",
            String(sample.count),
            "-c:v",
            "mjpeg",
            "-f",
            "image2pipe",
          ]);
          result.frames = frames(bytes, start, sample);
        }
        if (audio) {
          // Keep leading silence relative to the seek point when the audio starts late.
          const pcm = await decode([
            "-map",
            "0:a:0",
            "-af",
            "aresample=24000:async=1:first_pts=0",
            "-ac",
            "1",
            "-ar",
            "24000",
            "-f",
            "s16le",
          ]);
          // An audio stream can end before the video track.
          if (pcm.length < 600) {
            check(result.frames);
            return result;
          }
          const wav = pcmToWav(pcm, { sampleRate: 24000, channels: 1 });
          result.audio = {
            start_seconds: start,
            audio_url: `data:audio/wav;base64,${Buffer.from(wav).toString("base64")}`,
          };
        }
        return result;
      });
    },
  };
}
