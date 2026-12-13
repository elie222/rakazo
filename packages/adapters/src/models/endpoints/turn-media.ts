import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { AgentRunRequest, ModelBilling } from "@rakazo/adapter-kit";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import { isRecord } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { openLocalVideo } from "./local-video.js";
import type { RoundTimer, StartStream } from "./video-reads.js";
import { streamVideoReads, videoReads } from "./video-reads.js";

const audio = ["audio/mpeg", "audio/wav"];
const geminiMedia = [...audio, "audio/ogg", "video/mp4", "video/quicktime", "video/3gpp"];

/** Encode at the transport boundary, not in history, session recordings or checkpoints. */
export function withTurnMedia(
  load: NonNullable<AgentRunRequest["loadTurnMedia"]>,
  prompt: string,
  model: Pick<Model<Api>, "api" | "provider" | "id">,
  billing: ModelBilling | undefined,
  upload?: (data: Uint8Array) => Promise<string | undefined>,
) {
  const responses =
    model.api === "openai-responses" &&
    model.id === "gpt-6.3-astra" &&
    ((model.provider === "openai" && billing === "api_key") ||
      (model.provider === OPENAI_COMPATIBLE_PROVIDER_ID && billing === "custom_endpoint"));
  const gemini =
    model.api === "google-generative-ai" &&
    model.provider === "google" &&
    billing === "api_key" &&
    /^gemini-(?:2\.5|3(?:\.\d+)?)-(?:flash|pro)(?:-|$)/.test(model.id);
  if (!prompt || (!responses && !gemini)) return undefined;

  // Stateless tool continuations replay the same parts, without reading the files again.
  let local: ReturnType<typeof videoReads> | undefined;
  let inlineTokens = 512;
  const encode = async (signal?: AbortSignal) => {
    const files = await load(responses ? [...audio, "video/mp4"] : geminiMedia);
    const parts: Record<string, unknown>[] = [];
    for (const { mimeType, data } of files) {
      if (responses && mimeType === "video/mp4") {
        if (files.filter((file) => file.mimeType === "video/mp4").length !== 1) continue;
        if (!upload) {
          try {
            local = videoReads(
              await openLocalVideo(data, signal),
              model.provider === OPENAI_COMPATIBLE_PROVIDER_ID ? "function" : "native",
            );
            parts.push(local.reference);
          } catch {
            signal?.throwIfAborted();
            getLogger().warn("Local video unavailable; keeping the original attachment");
          }
          continue;
        }
        const id = await upload(data).catch(() => {
          getLogger().warn("Video upload interrupted; keeping the original attachment");
          return undefined;
        });
        if (id) parts.push({ type: "input_video_reference", execution: "server", file_id: id });
        continue;
      }
      // Estimate decoded media, not the token count of its base64 spelling.
      inlineTokens += 256 + Math.ceil(data.byteLength / (mimeType.startsWith("video/") ? 32 : 128));
      const base64 = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
      parts.push(
        responses
          ? { type: "input_audio", audio_url: `data:${mimeType};base64,${base64}` }
          : { inlineData: { mimeType, data: base64 } },
      );
    }
    return parts;
  };
  let encoded: ReturnType<typeof encode> | undefined;
  return (options: SimpleStreamOptions, start: StartStream, timer?: RoundTimer, budget = 65536) => {
    let active: typeof local;
    const wrapped: SimpleStreamOptions = {
      ...options,
      async onPayload(payload, requestedModel) {
        active = undefined;
        const replacement = await options.onPayload?.(payload, requestedModel);
        const body = replacement ?? payload;
        if (!isRecord(body)) return replacement;
        const messages = responses ? body.input : body.contents;
        if (!Array.isArray(messages)) return replacement;
        // Tool output and steering can also have role=user. Never guess from position.
        const key = responses ? "content" : "parts";
        const matches = messages.filter(
          (item) =>
            isRecord(item) &&
            item.role === "user" &&
            Array.isArray(item[key]) &&
            item[key].some((part) => isRecord(part) && part.text === prompt),
        );
        if (matches.length !== 1) return replacement;
        encoded ??= encode(options.signal).catch(() => {
          getLogger().warn("Turn media unavailable; keeping file attachments");
          return [];
        });
        const parts = await encoded;
        options.signal?.throwIfAborted();
        if (!parts.length || inlineTokens > budget) return replacement;
        const input = messages.map((item) =>
          item === matches[0] ? { ...item, [key]: [...item[key], ...parts] } : item,
        );
        local?.insert(input, messages.indexOf(matches[0]), budget - inlineTokens);
        const video = local
          ? local.tool
          : parts.some((part) => part.type === "input_video_reference")
            ? { type: "video_read", execution: "server" }
            : undefined;
        const tools = Array.isArray(body.tools) ? body.tools : [];
        // Never shadow a tool from the application or replay its results as attachment reads.
        if (video && "name" in video && tools.some((t) => isRecord(t) && t.name === video.name))
          return replacement;
        active = local;
        return {
          ...body,
          ...(local && {
            store: false,
            previous_response_id: undefined,
            parallel_tool_calls: false,
            include: [
              ...new Set([
                ...(Array.isArray(body.include) ? body.include : []),
                "reasoning.encrypted_content",
              ]),
            ],
          }),
          ...(video && { tools: [...tools, video] }),
          [responses ? "input" : "contents"]: input,
        };
      },
    };
    return responses && !upload
      ? streamVideoReads(wrapped, start, () => active, timer)
      : start(wrapped);
  };
}
