import {
  cancelResponseBody,
  MAX_RPC_RESPONSE_BYTES,
  readBoundedJsonResponse,
  withAbort,
} from "@rakazo/core";
import { errorText } from "./user-error";
export const RPC_TIMEOUT_MS = 8000;
export let clientBuild: { headers: () => Record<string, string>; onUpdateRequired: () => void } = {
  headers: () => ({}),
  onUpdateRequired: () => {},
};
/** The app names its build on every request and decides what a refused build does. */
export function configureClientBuild(options: typeof clientBuild): void {
  clientBuild = options;
}
export type SessionRequest = { apiBase: string; token: string; headers: Record<string, string> };

export async function requestAsSession<T>(
  record: SessionRequest,
  path: string,
  body: string,
  read: (response: Response, signal: AbortSignal) => T | Promise<T>,
  timeoutMs = RPC_TIMEOUT_MS,
): Promise<T | null> {
  const url = `${record.apiBase}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await withAbort(
      // Not fetchServer: it reads the headers configured for the current server, and after
      // a switch those belong to the new one — only the record still carries this server's.
      fetch(url, {
        method: "POST",
        // Reject redirects where supported; native fetch also needs response validation below.
        redirect: "error",
        // Bearer only: this server's cookie must not reach the jar other servers share.
        credentials: "omit",
        headers: {
          "content-type": "application/json",
          origin: "rakazo://",
          authorization: `Bearer ${record.token}`,
          ...clientBuild.headers(),
          ...record.headers,
        },
        body,
        signal: controller.signal,
      }),
      controller.signal,
      "Request timed out",
    );
    // Native fetch can follow redirects; only the requested endpoint itself confirms delivery.
    if (response.url) {
      const requested = new URL(url);
      const answered = new URL(response.url);
      if (
        answered.origin !== requested.origin ||
        answered.pathname.replace(/\/$/, "") !== requested.pathname
      ) {
        return null;
      }
    } else if (response.redirected) {
      return null;
    }
    return await read(response, controller.signal);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export type SessionRpcResult<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error?: string; unauthorized?: boolean };

/** Sends one oRPC call against a specific session without touching or expiring the active session. */
export async function sessionRpc<T = unknown>(
  record: SessionRequest,
  spaceId: string,
  proc: string,
  body: unknown = {},
  options?: { timeoutMs?: number; expectJson?: boolean },
): Promise<SessionRpcResult<T>> {
  const result = await requestAsSession<SessionRpcResult<T>>(
    {
      ...record,
      headers: { ...record.headers, ...(spaceId ? { "x-rakazo-space-id": spaceId } : {}) },
    },
    `/rpc/${proc}`,
    JSON.stringify({ json: body }),
    async (response, signal) => {
      if (response.ok) {
        if (!options?.expectJson) {
          cancelResponseBody(response);
          return { ok: true, data: undefined as T };
        }
        const parsed = await readBoundedJsonResponse<{ json?: T }>(
          response,
          MAX_RPC_RESPONSE_BYTES,
          signal,
        ).catch(() => ({ json: undefined as T }));
        return { ok: true, data: parsed.json as T };
      }
      const parsed = await readBoundedJsonResponse<{ json?: { message?: unknown } }>(
        response,
        MAX_RPC_RESPONSE_BYTES,
        signal,
      ).catch(() => ({ json: undefined }));
      const message =
        typeof parsed.json?.message === "string" ? errorText(parsed.json.message) : undefined;
      return {
        ok: false,
        error: message || undefined,
        ...(response.status === 401 ? { unauthorized: true } : {}),
      };
    },
    options?.timeoutMs,
  );
  return result ?? { ok: false };
}
