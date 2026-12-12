export const VIDEO_READ_UNAVAILABLE =
  "Cannot return this clip. Try a shorter interval or fewer, smaller frames.";

export const SEGMENT_TOOL = {
  type: "function",
  name: "read_attachment_segment",
  description:
    "Read up to 60 seconds of the attached video. Returns timestamped frames (up to 2 per second, 16 total) and available audio. Choose shorter intervals for detail.",
  strict: true,
  parameters: {
    type: "object",
    properties: { start_seconds: { type: "number" }, end_seconds: { type: "number" } },
    required: ["start_seconds", "end_seconds"],
    additionalProperties: false,
  },
};

export function videoAttachment(duration: number, hasAudio: boolean) {
  return `Attached video: ${duration} seconds, ${hasAudio ? "with audio" : "silent"}.`;
}
