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
): Promise<T | null> {
  const url = `${record.apiBase}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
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

/** A parked pin write must never recover, expire or mutate the active session. */
export async function updateSessionChatPin(
  record: SessionRequest,
  spaceId: string,
  kind: "bot" | "group",
  chatId: string,
  pinned: boolean,
): Promise<{ ok: true } | { ok: false; error?: string }> {
  const result = await requestAsSession<{ ok: true } | { ok: false; error?: string }>(
    {
      ...record,
      headers: { ...record.headers, ...(spaceId ? { "x-rakazo-space-id": spaceId } : {}) },
    },
    `/rpc/${kind}s/update`,
    JSON.stringify({
      json: { ...(kind === "bot" ? { botId: chatId } : { groupId: chatId }), pinned },
    }),
    async (response, signal) => {
      if (response.ok) {
        cancelResponseBody(response);
        return { ok: true };
      }
      const parsed = await readBoundedJsonResponse<{ json?: { message?: unknown } }>(
        response,
        MAX_RPC_RESPONSE_BYTES,
        signal,
      ).catch(() => ({ json: undefined }));
      const message =
        typeof parsed.json?.message === "string" ? errorText(parsed.json.message) : undefined;
      return { ok: false, error: message || undefined };
    },
  );
  return result ?? { ok: false };
}
