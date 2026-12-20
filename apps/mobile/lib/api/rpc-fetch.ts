import type { RpcPath } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { fetchServer } from "./server-headers";

export type PhoneOrigin = () => string | undefined;

// Android's default fetch can forward POST bodies on redirects. Expo disables both kinds
// of redirect in OkHttp and can send just this request without any ambient cookies.
export async function phoneTransport(origin: PhoneOrigin) {
  const transport = await bestEffort("load the phone send transport", import("expo/fetch"));
  return transport && { fetch: transport.fetch, origin };
}

export async function postRpc(
  proc: RpcPath,
  apiBase: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
  phone?: Awaited<ReturnType<typeof phoneTransport>>,
) {
  const url = `${apiBase}/rpc/${proc}`;
  const init = {
    method: "POST",
    headers: { "content-type": "application/json", origin: "rakazo://", ...headers },
    signal,
  };
  const deviceToken = headers.authorization && phone?.origin();
  if (phone && deviceToken && typeof body === "object") {
    try {
      return await fetchServer(
        url,
        {
          ...init,
          credentials: "omit",
          redirect: "error",
          body: JSON.stringify({ json: { ...body, deviceToken } }),
        },
        apiBase,
        phone.fetch,
      );
    } catch {
      // A native error with request details must not reach telemetry or the saved outbox.
      throw new TypeError("Network request failed");
    }
  }
  return fetchServer(url, { ...init, body: JSON.stringify({ json: body }) }, apiBase);
}
