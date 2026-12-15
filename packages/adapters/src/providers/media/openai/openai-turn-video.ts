import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentRunModel, ModelBilling } from "@rakazo/adapter-kit";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import {
  cancelResponseBody,
  deadlineSignal,
  isRecord,
  readBoundedJsonResponse,
} from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { createOpenAiCompatibleFetch } from "../../../runtime/pi/models/pi-openai-compatible-provider.js";

export function responsesMediaMode(
  model: Pick<Model<Api>, "api" | "provider" | "id">,
  billing: ModelBilling | undefined,
) {
  if (model.api !== "openai-responses" || model.id !== "gpt-6.3-astra") return undefined;
  if (model.provider === "openai" && billing === "api_key") return "native";
  if (model.provider === OPENAI_COMPATIBLE_PROVIDER_ID && billing === "custom_endpoint")
    return "function";
  return undefined;
}

/** One temporary MP4 on the selected connection, never a fallback or a separate OpenAI account. */
export function turnVideo(
  config: AgentRunModel,
  baseUrl: string,
  signal: AbortSignal,
  modelFetch?: typeof fetch,
) {
  if (config.zeroDataRetention || config.oauth) return undefined;
  const compatible = config.provider === OPENAI_COMPATIBLE_PROVIDER_ID;
  let end = baseUrl.length;
  while (end && baseUrl[end - 1] === "/") end--;
  const base = baseUrl.slice(0, end);
  if (!compatible && (config.provider !== "openai" || base !== "https://api.openai.com/v1"))
    return undefined;
  const send = compatible
    ? createOpenAiCompatibleFetch(modelFetch, undefined, {
        allowPrivate: config.allowPrivateEndpoint,
        headers: config.headers,
      })
    : (modelFetch ?? fetch);
  const headers = new Headers();
  if (config.apiKey) headers.set("authorization", `Bearer ${config.apiKey}`);
  const url = `${base}/files`;
  let fileId: string | undefined;
  return {
    async upload(data: Uint8Array) {
      signal.throwIfAborted();
      const form = new FormData();
      const filename = `${crypto.randomUUID()}.mp4`;
      form.set("file", new Blob([new Uint8Array(data)], { type: "video/mp4" }), filename);
      form.set("purpose", "user_data");
      // A lost upload response or a stopped worker must not leave an indefinite file.
      form.set("expires_after[anchor]", "created_at");
      form.set("expires_after[seconds]", "3600");
      const deadline = deadlineSignal(30_000, signal);
      const response = await send(url, {
        method: "POST",
        headers,
        body: form,
        redirect: "error",
        signal: deadline,
      });
      if (!response.ok) {
        cancelResponseBody(response);
        return undefined;
      }
      const file = await readBoundedJsonResponse<unknown>(response, 16_384, deadline);
      if (
        !isRecord(file) ||
        typeof file.id !== "string" ||
        !/^file-[a-zA-Z0-9_-]{1,128}$/.test(file.id)
      )
        return undefined;
      // A valid upload receipt can still be unusable as model input. Keep its
      // handle for cleanup, never an arbitrary path or an ID from a failed POST.
      fileId = file.id;
      if (file.filename !== filename || file.purpose !== "user_data") return undefined;
      return fileId;
    },
    async dispose() {
      if (!fileId) return;
      try {
        // Cancellation of the model request must not also cancel cleanup.
        const response = await send(`${url}/${fileId}`, {
          method: "DELETE",
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        });
        cancelResponseBody(response);
        if (response.ok || response.status === 404) return;
      } catch {
        // Do not log provider errors containing attachment or connection details.
      }
      getLogger().warn("Could not remove the temporary video from the model provider");
    },
  };
}
