import { ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import { isRecord } from "@rakazo/core";
import { openLocalMedia } from "./local-video.js";
import { sampleSegment, segmentLimits } from "./video-reads.js";

/** One main-agent invocation. No raw bytes or data URLs in Pi messages or tool receipts. */
export function fileMediaReads(signal: AbortSignal, open = openLocalMedia) {
  const limits = segmentLimits();
  const clips = new Map<
    string,
    { ref: string; parts: Record<string, unknown>[]; tokens: number; images: number }
  >();
  let tokensLeft = 65536;
  let slotsLeft = Infinity;
  return {
    limits,
    get pending() {
      return clips.size > 0;
    },
    async read(id: string, args: Record<string, unknown>, data: Uint8Array, mime: string) {
      signal.throwIfAborted();
      // Pi appends the Responses item id after the provider call id.
      const callId = id.split("|")[0];
      if (
        !callId ||
        clips.has(callId) ||
        !limits.callsLeft ||
        !data.length ||
        data.length > ATTACHMENT_MAX_BYTES
      )
        return { error: "File media read unavailable or limit reached." };
      const start = args.start_seconds ?? 0;
      const end = args.end_seconds;
      const mode = args.media_mode ?? "auto";
      if (
        typeof start !== "number" ||
        !Number.isFinite(start) ||
        start < 0 ||
        (end != null &&
          (typeof end !== "number" || !Number.isFinite(end) || end <= start || end - start > 60)) ||
        (mode !== "auto" && mode !== "audio" && mode !== "frames" && mode !== "both")
      )
        return { error: "Invalid media interval or mode. Read at most 60 seconds." };
      limits.callsLeft--;
      try {
        const source = await open(data, mime, signal);
        const { duration_seconds, has_audio, width } = source.metadata;
        if (start >= duration_seconds)
          return { error: "Outside media duration.", duration_seconds };
        if ((mode === "audio" || mode === "both") && !has_audio)
          return { error: "No audio track.", has_audio };
        if ((mode === "frames" || mode === "both") && !width) return { error: "No video track." };
        const stop = Math.min(end ?? start + 30, duration_seconds);
        const frames = width && mode !== "audio" ? slotsLeft : 0;
        if (!frames && (mode === "frames" || mode === "both"))
          return { error: "No image slots left." };
        const parts = await sampleSegment(source, start, stop, frames, mode !== "frames", signal);
        signal.throwIfAborted();
        const images = parts.filter((p) => p.type === "input_image").length;
        const audio = parts.some((p) => p.type === "input_audio");
        if (!parts.length || (mode === "both" && !audio))
          return { error: "Missing track in this interval." };
        const bytes = Buffer.byteLength(JSON.stringify(parts));
        const tokens = images * 1024 + Math.ceil(bytes / 512) + 256;
        if (
          bytes > limits.remaining ||
          tokens > tokensLeft ||
          images > slotsLeft ||
          clips.has(callId)
        )
          return { error: "Media budget exceeded. Try a shorter interval or audio only." };
        limits.remaining -= bytes;
        slotsLeft -= images;
        tokensLeft -= tokens;
        const ref = crypto.randomUUID();
        clips.set(callId, { ref, parts, tokens, images });
        return {
          media_ref: ref,
          duration_seconds,
          start_seconds: start,
          end_seconds: stop,
          has_audio,
          audio,
          frames: images,
          ...(stop < duration_seconds && { next_seconds: stop }),
          note: "If no audio or images accompany this receipt, that media was not delivered. Read it again if needed.",
        };
      } catch {
        signal.throwIfAborted();
        return { error: "Could not decode this media interval." };
      }
    },
    // Only an exact, unambiguous call + per-read receipt pair is eligible. Trimming, ID
    // rewriting, failed calls and checkpoint replay must not attach a clip elsewhere.
    inject(input: unknown[], budget: number, slots: number) {
      const messages = [...input];
      for (const [id, clip] of clips) {
        const pair = input.filter(isRecord).filter((item) => item.call_id === id);
        const [call, result] = pair;
        if (
          pair.length !== 2 ||
          call?.type !== "function_call" ||
          call.name !== "read_file" ||
          result?.type !== "function_call_output" ||
          typeof result.output !== "string" ||
          !result.output.includes(clip.ref)
        )
          continue;
        if (clip.tokens > budget || clip.images > slots) {
          messages[input.indexOf(result)] = {
            ...result,
            output:
              "Media omitted: insufficient context or image slots. Try a shorter segment or audio only.",
          };
          continue;
        }
        messages[input.indexOf(result)] = {
          ...result,
          output: [{ type: "input_text", text: result.output }, ...clip.parts],
        };
        budget -= clip.tokens;
        slots -= clip.images;
      }
      return { messages, budget, slots };
    },
    // Keep decoded memory bounded even if history or an image limit changes on replay.
    constrain(tokens: number, slots: number) {
      tokensLeft = Math.min(tokensLeft, tokens);
      slotsLeft = Math.min(slotsLeft, slots);
    },
  };
}
