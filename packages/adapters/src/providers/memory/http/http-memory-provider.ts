import type {
  AdapterContext,
  AdapterDescriptor,
  SemanticMemoryCapabilities,
  SemanticMemoryForgetRequest,
  SemanticMemoryProvider,
  SemanticMemoryPurgeHistoryRequest,
  SemanticMemoryRecallRequest,
  SemanticMemoryResponse,
  SemanticMemoryResult,
  SemanticMemorySaveRequest,
} from "@rakazo/adapter-kit";

export interface HttpMemoryProviderOptions {
  /** Base URL for the memory backend (trailing slashes are stripped). */
  baseUrl: string;
  /** Optional bearer token sent in `Authorization: Bearer <token>`. */
  token?: string;
  /** Injectable fetch implementation for testing. */
  fetch?: typeof fetch;
}

/**
 * Provider-neutral HTTP adapter for `SemanticMemoryProvider` using a fixed JSON schema:
 * - `POST {baseUrl}/recall` -> `{ results: SemanticMemoryResult[] }` (or array)
 * - `POST {baseUrl}/save` -> `2xx`
 * - `POST {baseUrl}/purge-history` -> `{ recheck?: true }`
 * - `POST {baseUrl}/forget` -> `{ id: string; expired: boolean; reason: string | null }`
 */
export class HttpMemoryProvider implements SemanticMemoryProvider {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpMemoryProviderOptions) {
    const trimmed = options.baseUrl.trim().replace(/\/+$/, "");
    if (!trimmed) throw new Error("HTTP memory provider requires a baseUrl.");
    this.baseUrl = trimmed;
    this.token = options.token?.trim() || undefined;
    this.fetchImpl = options.fetch ?? fetch;
  }

  describe(): AdapterDescriptor<SemanticMemoryCapabilities> {
    return {
      id: "http",
      contractVersion: "1",
      capabilities: {
        recall: true,
        save: true,
        purgeHistory: true,
        sharedScope: true,
      },
    };
  }

  async recall(
    request: SemanticMemoryRecallRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse<SemanticMemoryResult[]>> {
    const res = await this.post<unknown>("/recall", request, context);
    if (!res.ok) return res;
    const raw = Array.isArray(res.value)
      ? res.value
      : res.value && typeof res.value === "object" && "results" in res.value
        ? (res.value as { results?: unknown }).results
        : undefined;
    if (!Array.isArray(raw)) {
      return { ok: false, error: "HTTP memory /recall response must be an array of results." };
    }
    return { ok: true, value: raw as SemanticMemoryResult[] };
  }

  async save(
    request: SemanticMemorySaveRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse> {
    const res = await this.post<unknown>("/save", request, context, true);
    return res.ok ? { ok: true, value: undefined } : res;
  }

  async purgeHistory(
    request: SemanticMemoryPurgeHistoryRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse & { recheck?: true }> {
    const res = await this.post<{ recheck?: unknown }>("/purge-history", request, context, true);
    if (!res.ok) return res;
    return res.value?.recheck === true
      ? { ok: true, value: undefined, recheck: true }
      : { ok: true, value: undefined };
  }

  async forget(
    request: SemanticMemoryForgetRequest,
    context: AdapterContext,
  ): Promise<SemanticMemoryResponse<{ id: string; expired: boolean; reason: string | null }>> {
    const res = await this.post<{ id?: unknown; expired?: unknown; reason?: unknown }>(
      "/forget",
      request,
      context,
    );
    if (!res.ok) return res;
    if (typeof res.value?.id !== "string" || typeof res.value?.expired !== "boolean") {
      return { ok: false, error: "HTTP memory /forget response is missing id or expired." };
    }
    return {
      ok: true,
      value: {
        id: res.value.id,
        expired: res.value.expired,
        reason: typeof res.value.reason === "string" ? res.value.reason : null,
      },
    };
  }

  private async post<T>(
    path: string,
    body: unknown,
    context: AdapterContext,
    allowEmpty = false,
  ): Promise<SemanticMemoryResponse<T>> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: context.signal,
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (!response.ok) {
      const accountRefused = response.status === 401 || response.status === 403;
      return {
        ok: false,
        error: `HTTP memory ${path} failed with ${response.status}.`,
        ...(accountRefused ? { accountRefused: true as const } : {}),
      };
    }
    const text = await response.text();
    if (!text.trim()) {
      return allowEmpty
        ? { ok: true, value: undefined as T }
        : { ok: false, error: `HTTP memory ${path} returned an empty response.` };
    }
    try {
      return { ok: true, value: JSON.parse(text) as T };
    } catch {
      return { ok: false, error: `HTTP memory ${path} returned invalid JSON.` };
    }
  }
}
