import {
  deadlineSignal,
  readErrorTextWithin,
  readResponseWithin,
  redactSecrets,
} from "@rakazo/core";
export const MAX_CREATEOS_ERROR_RESPONSE_BYTES = 8 * 1024;
export const MAX_CREATEOS_SUCCESS_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BODY_CHARS = 2_000;
const CREATEOS_ERROR_RESPONSE_TIMEOUT_MS = 1_000;
const CREATEOS_SUCCESS_RESPONSE_TIMEOUT_MS = 30_000;
/**
 * CreateOS fails with a JSend envelope: `{"status":"fail","data":{...}}` for client errors,
 * where `data.code` is stable, and `{"status":"error","message":...}` for server faults.
 */
export function parseCreateOSFailure(text: string): { detail: string; code?: string } {
  let envelope: unknown;
  try {
    envelope = JSON.parse(text);
  } catch {
    return { detail: text.trim() };
  }
  const { status, data, message } = (envelope ?? {}) as {
    status?: unknown;
    data?: unknown;
    message?: unknown;
  };
  if (status === "error") return { detail: typeof message === "string" ? message : "" };
  if (status !== "fail") return { detail: "" };
  if (typeof data === "string") return { detail: data };
  if (!data || typeof data !== "object") return { detail: "" };
  const code = (data as { code?: unknown }).code;
  return {
    detail: Object.entries(data)
      .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
      .join(", "),
    ...(typeof code === "string" && code ? { code } : {}),
  };
}

/** Provider error text can echo the API key, the control plane URL or signed links. */
export function sanitizeCreateOSDetail(detail: string, secrets: readonly string[]): string {
  return redactSecrets(
    detail
      .replace(/https?:\/\/[^\s<>"']+/gi, "[redacted URL]")
      .replace(/Bearer\s+[^\s,;]+/gi, "Bearer [redacted]"),
    secrets.filter((secret) => secret.length > 0),
  )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 512);
}

export async function readCreateOSJson<T>(response: Response, signal: AbortSignal): Promise<T> {
  const bytes = await readCreateOSBody(response, MAX_CREATEOS_SUCCESS_RESPONSE_BYTES, signal);
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

export function readCreateOSBody(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  return readResponseWithin(response, {
    maxBytes,
    tooLargeMessage: `CreateOS response exceeds ${maxBytes} bytes`,
    signal: deadlineSignal(CREATEOS_SUCCESS_RESPONSE_TIMEOUT_MS, signal),
  });
}

export async function readCreateOSErrorBody(
  response: Response,
  signal: AbortSignal,
): Promise<string> {
  const text = await readErrorTextWithin(response, {
    maxBytes: MAX_CREATEOS_ERROR_RESPONSE_BYTES,
    timeoutMs: CREATEOS_ERROR_RESPONSE_TIMEOUT_MS,
    signal,
  });
  return text.slice(0, MAX_ERROR_BODY_CHARS);
}
