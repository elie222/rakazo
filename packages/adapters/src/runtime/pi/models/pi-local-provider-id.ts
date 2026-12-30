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
