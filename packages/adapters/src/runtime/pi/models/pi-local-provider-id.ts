import { ModelHeadersSchema } from "@rakazo/contracts";
import { z } from "zod";

/**
 * Local OpenAI-compatible model server (Ollama, LM Studio, llama.cpp, MLX).
 * Kept apart from pi-local-provider.ts so the runtime limits can name it without loading the provider.
 */
export const LOCAL_PROVIDER_ID = "local";

/** `off` declares that the local server does not cache prompts. */
export const LOCAL_PROMPT_CACHE_ENV = "RAKAZO_LOCAL_PROMPT_CACHE";

/** Whether the operator declared that the server behind `providerId` does not cache prompts. */
export function promptCacheDeclaredOff(
  providerId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    providerId === LOCAL_PROVIDER_ID && env[LOCAL_PROMPT_CACHE_ENV]?.trim().toLowerCase() === "off"
  );
}

const namedModels = z.array(
  z.strictObject({ id: z.string().trim().min(1), name: z.string().trim().optional() }),
);

/** Preserve list order because the first model can serve automatic reviews. */
export function localModelEntries(env: NodeJS.ProcessEnv = process.env) {
  const raw = env.RAKAZO_LOCAL_MODELS?.trim() ?? "";
  if (!raw.startsWith("[")) {
    return raw
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean)
      .map((id) => ({ id, name: id }));
  }
  try {
    return namedModels.parse(JSON.parse(raw)).map(({ id, name }) => ({ id, name: name || id }));
  } catch {
    throw new Error(
      "RAKAZO_LOCAL_MODELS expects a JSON array of models with an id and optional name",
    );
  }
}

export function localModelIds(env: NodeJS.ProcessEnv = process.env): string[] {
  return localModelEntries(env).map(({ id }) => id);
}

/** Bearer key for a local server that requires one; unset sends the placeholder `local`. */
export function localModelsApiKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.RAKAZO_LOCAL_MODELS_API_KEY?.trim() || undefined;
}

const LOCAL_HEADERS_ENV = "RAKAZO_LOCAL_MODELS_HEADERS";

/**
 * Extra headers sent with every local model request, for gateways that authenticate or route
 * by header (for example Azure's `api-key`). Values stay on the server and are redacted from run
 * output. Errors name the variable and never echo names or values.
 */
export function localModelHeaders(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  const raw = env[LOCAL_HEADERS_ENV]?.trim();
  if (!raw) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`${LOCAL_HEADERS_ENV} expects a JSON object of header names and values`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${LOCAL_HEADERS_ENV} expects a JSON object of header names and values`);
  }
  const parsed = ModelHeadersSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(
      `${LOCAL_HEADERS_ENV} must use allowed header names with printable values (up to 8 headers; Authorization is set by RAKAZO_LOCAL_MODELS_API_KEY)`,
    );
  }
  return parsed.data;
}
