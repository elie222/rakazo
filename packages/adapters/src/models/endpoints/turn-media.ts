import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { AgentRunRequest, ModelBilling } from "@rakazo/adapter-kit";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import { isRecord } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";

const audio = ["audio/mpeg", "audio/wav"];
const geminiMedia = [...audio, "audio/ogg", "video/mp4", "video/quicktime", "video/3gpp"];

/** Encode at the transport boundary, not in history, session recordings or checkpoints. */
export function withTurnMedia(
  load: NonNullable<AgentRunRequest["loadTurnMedia"]>,
  prompt: string,
  model: Pick<Model<Api>, "api" | "provider" | "id">,
  billing: ModelBilling | undefined,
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
  const encode = async () => {
    const files = await load(responses ? audio : geminiMedia);
    return files.map(({ mimeType, data }) => {
      const base64 = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
      return responses
        ? { type: "input_audio", audio_url: `data:${mimeType};base64,${base64}` }
        : { inlineData: { mimeType, data: base64 } };
    });
  };
  let encoded: ReturnType<typeof encode> | undefined;
  return (options: SimpleStreamOptions): SimpleStreamOptions => ({
    ...options,
    async onPayload(payload, requestedModel) {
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
      encoded ??= encode().catch(() => {
        getLogger().warn("Turn media unavailable; keeping file attachments");
        return [];
      });
      const parts = await encoded;
      options.signal?.throwIfAborted();
      if (!parts.length) return replacement;
      return {
        ...body,
        [responses ? "input" : "contents"]: messages.map((item) =>
          item === matches[0] ? { ...item, [key]: [...item[key], ...parts] } : item,
        ),
      };
    },
  });
}
