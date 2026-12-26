import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { AgentRunModel, AgentRunRequest } from "@rakazo/adapter-kit";
import { isRecord } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { modelProviderDefinition } from "../model-provider-registry.js";

/** Keep attachment bytes out of transcripts, checkpoints and fallback requests. */
export function turnMedia(
  load: NonNullable<AgentRunRequest["loadTurnMedia"]>,
  model: Model<Api>,
  config: AgentRunModel,
) {
  if (
    config.billing !== "api_key" ||
    config.oauth ||
    config.baseUrl ||
    config.provider !== model.provider
  )
    return;
  const types = modelProviderDefinition(model.provider)?.inlineMedia?.(model.id, model.api);
  if (!types) return;
  const responses = model.api === "openai-responses";
  const key = responses ? "input" : "contents";
  const content = responses ? "content" : "parts";
  let loaded: ReturnType<typeof load> | undefined;
  let originalCount: number | undefined;
  return (options: SimpleStreamOptions, prompt: string, budget: number): SimpleStreamOptions => ({
    ...options,
    async onPayload(payload, requestedModel) {
      const replacement = await options.onPayload?.(payload, requestedModel);
      const body = replacement ?? payload;
      if (!isRecord(body) || budget <= 0) return replacement;
      const messages = body[key];
      if (!Array.isArray(messages)) return replacement;
      const matches = messages.filter(
        (item) =>
          isRecord(item) &&
          item.role === "user" &&
          Array.isArray(item[content]) &&
          item[content].some((part) => isRecord(part) && part.text === prompt),
      );
      const target = matches.at(-1);
      // Only the opening request can establish the prompt. Steering can add other user messages.
      if (
        !target ||
        (originalCount === undefined
          ? target !== messages.at(-1)
          : matches.length !== originalCount)
      )
        return replacement;
      originalCount ??= matches.length;
      loaded ??= load(types).catch(() => {
        getLogger().warn("Turn media unavailable; keeping file attachments");
        return [];
      });
      const files = await loaded;
      options.signal?.throwIfAborted();
      // A conservative estimate for compressed media. Duration is unknown without decoding.
      const tokens = files.reduce(
        (sum, file) =>
          sum +
          256 +
          Math.ceil(file.data.byteLength / (file.mimeType.startsWith("video/") ? 32 : 128)),
        512,
      );
      if (!files.length || tokens > budget) return replacement;
      const parts = files.map(({ mimeType, data }) => {
        const base64 = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString(
          "base64",
        );
        return responses
          ? { type: "input_audio", audio_url: `data:${mimeType};base64,${base64}` }
          : { inlineData: { mimeType, data: base64 } };
      });
      return {
        ...body,
        [key]: messages.map((item) =>
          item === target ? { ...item, [content]: [...item[content], ...parts] } : item,
        ),
      };
    },
  });
}
