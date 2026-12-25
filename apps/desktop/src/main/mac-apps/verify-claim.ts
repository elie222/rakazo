import { isDeepStrictEqual } from "node:util";
import { MAC_DEVICE_PREFIX, NativeCalendarRequest } from "@rakazo/contracts";

import { secureHttpOrigin } from "@rakazo/contracts/network-host";

export async function verifyMacClaim(
  frameUrl: string,
  request: unknown,
  attemptId: string | undefined,
  signal: AbortSignal,
  fetchClaim: (url: string, init: RequestInit) => Promise<Response>,
) {
  const { id, runId, threadId, operation } = NativeCalendarRequest.parse(request);
  const { deviceKey, spaceId, botId } = request as {
    deviceKey: unknown;
    spaceId: unknown;
    botId: unknown;
  };
  if (!attemptId && typeof botId !== "string") return false;
  if (typeof deviceKey !== "string" || !deviceKey.startsWith(MAC_DEVICE_PREFIX)) return false;
  const origin = secureHttpOrigin(frameUrl);
  if (!origin) return false;
  const method = attemptId ? "nativeCalendarClaim" : "nativeCalendarPending";
  const url = new URL(`/rpc/threads/${method}`, origin).href;
  const started = performance.now();
  const response = await fetchClaim(url, {
    method: "POST",
    credentials: "include",
    redirect: "error",
    headers: {
      "content-type": "application/json",
      ...(typeof spaceId === "string" && spaceId ? { "x-rakazo-space-id": spaceId } : {}),
    },
    signal,
    body: JSON.stringify({
      json: attemptId ? { id, runId, threadId, deviceKey, attemptId } : { botId, deviceKey },
    }),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return false;
  }
  const envelope: unknown = await response.json();
  if (!envelope || typeof envelope !== "object" || !("json" in envelope)) return false;
  const rows = attemptId ? [envelope.json] : envelope.json;
  if (!Array.isArray(rows)) return false;
  return rows.some((row: unknown) => {
    const claim = NativeCalendarRequest.safeParse(row);
    return (
      claim.success &&
      claim.data.id === id &&
      claim.data.runId === runId &&
      claim.data.threadId === threadId &&
      claim.data.remainingMs > performance.now() - started &&
      isDeepStrictEqual(claim.data.operation, operation)
    );
  });
}
