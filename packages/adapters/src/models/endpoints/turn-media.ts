import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { AgentRunRequest, ModelBilling } from "@rakazo/adapter-kit";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import { isRecord } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import type { fileMediaReads } from "./file-media.js";
import { openLocalVideo } from "./local-video.js";
import type { RoundTimer, StartStream } from "./video-reads.js";
import { streamVideoReads, videoReads } from "./video-reads.js";

const audio = ["audio/mpeg", "audio/wav"];
const videos = ["video/mp4", "video/quicktime", "video/3gpp"];
const geminiMedia = [...audio, "audio/ogg", ...videos];

export function supportsFileMedia(
  model: Pick<Model<Api>, "api" | "provider" | "id">,
  billing: ModelBilling | undefined,
) {
  return (
    model.api === "openai-responses" &&
    model.id === "gpt-6.3-astra" &&
    model.provider === OPENAI_COMPATIBLE_PROVIDER_ID &&
    billing === "custom_endpoint"
  );
}

/** Encode at the transport boundary, not in history, session recordings or checkpoints. */
export function withTurnMedia(
  load: NonNullable<AgentRunRequest["loadTurnMedia"]>,
  prompt: string,
  model: Pick<Model<Api>, "api" | "provider" | "id">,
  billing: ModelBilling | undefined,
  upload?: (data: Uint8Array) => Promise<string | undefined>,
  reads?: ReturnType<typeof fileMediaReads>,
) {
  const responses =
    model.api === "openai-responses" &&
    model.id === "gpt-6.3-astra" &&
    ((model.provider === "openai" && billing === "api_key") || supportsFileMedia(model, billing));
  const gemini =
    model.api === "google-generative-ai" &&
    model.provider === "google" &&
    billing === "api_key" &&
    /^gemini-(?:2\.5|3(?:\.\d+)?)-(?:flash|pro)(?:-|$)/.test(model.id);
  if (!prompt || (!responses && !gemini)) return undefined;

  // Stateless tool continuations replay the same parts, without reading the files again.
  let local: ReturnType<typeof videoReads> | undefined;
  let inlineTokens = 512;
  const encode = async (budget: number, signal?: AbortSignal) => {
    const accepted = responses ? [...audio, ...(upload ? ["video/mp4"] : videos)] : geminiMedia;
    const files = (await load(accepted)).filter((file) => accepted.includes(file.mimeType));
    // Check the entire turn before even the first upload, independent of attachment order.
    for (const { mimeType, data } of files) {
      const video = videos.includes(mimeType);
      if (!responses || !video)
        inlineTokens += 256 + Math.ceil(data.byteLength / (video ? 32 : 128));
    }
    if (inlineTokens > budget) return [];
    const parts: Record<string, unknown>[] = [];
    for (const { mimeType, data } of files) {
      if (responses && videos.includes(mimeType)) {
        if (files.filter((file) => videos.includes(file.mimeType)).length !== 1) continue;
        if (!upload) {
          try {
            local = videoReads(
              await openLocalVideo(data, signal),
              model.provider === OPENAI_COMPATIBLE_PROVIDER_ID ? "function" : "native",
              reads?.limits,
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
  let originalMatches: number | undefined;
  return (
    options: SimpleStreamOptions,
    start: StartStream,
    timer?: RoundTimer,
    budget = 65536,
    imageSlots = Infinity,
  ) => {
    let active: typeof local;
    const wrapped: SimpleStreamOptions = {
      ...options,
      async onPayload(payload, requestedModel) {
        active = undefined;
        let replacement = await options.onPayload?.(payload, requestedModel);
        const body = replacement ?? payload;
        if (!isRecord(body)) return replacement;
        const original = responses ? body.input : body.contents;
        if (!Array.isArray(original)) return replacement;
        // Recompute on each stateless continuation. A tool result is not a user attachment:
        // it is bound by call ID even when prompt matching would be ambiguous.
        const injected = reads?.pending ? reads.inject(original, budget, imageSlots) : undefined;
        const messages = injected?.messages ?? original;
        const available = injected?.budget ?? budget;
        const slots = injected?.slots ?? imageSlots;
        const stateless = () =>
          local || injected
            ? {
                store: false,
                previous_response_id: undefined,
                parallel_tool_calls: false,
                include: [
                  ...new Set([
                    ...(Array.isArray(body.include) ? body.include : []),
                    "reasoning.encrypted_content",
                  ]),
                ],
              }
            : undefined;
        if (injected) replacement = { ...body, input: messages, ...stateless() };
        // Tool output and steering can also have role=user. Never guess from position.
        const key = responses ? "content" : "parts";
        const matches = messages.filter(
          (item) =>
            isRecord(item) &&
            item.role === "user" &&
            Array.isArray(item[key]) &&
            item[key].some((part) => isRecord(part) && part.text === prompt),
        );
        // On the first request the current prompt is last. Never reassign a clip to
        // a later steering message or tool output on a continuation.
        const target =
          matches.length === 1
            ? matches[0]
            : (!encoded || matches.length === originalMatches) && matches.at(-1) === messages.at(-1)
              ? matches.at(-1)
              : undefined;
        if (!target) return replacement;
        originalMatches ??= matches.length;
        encoded ??= encode(available, options.signal).catch(() => {
          getLogger().warn("Turn media unavailable; keeping file attachments");
          return [];
        });
        const parts = await encoded;
        options.signal?.throwIfAborted();
        if (!parts.length || inlineTokens > available) return replacement;
        const input = messages.map((item) =>
          item === target ? { ...item, [key]: [...item[key], ...parts] } : item,
        );
        if (
          local &&
          !local.insert(input, messages.indexOf(target), available - inlineTokens, slots)
        )
          return replacement;
        reads?.constrain(
          available - inlineTokens - (local?.usage.tokens ?? 0),
          slots - (local?.usage.images ?? 0),
        );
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
          ...stateless(),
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
