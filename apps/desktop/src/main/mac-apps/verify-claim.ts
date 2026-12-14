import { isDeepStrictEqual } from "node:util";
import { MAC_DEVICE_PREFIX, NATIVE_DEVICE_HEADER, NativeCalendarRequest } from "@rakazo/contracts";

export async function verifyMacClaim(
  frameUrl: string,
  request: unknown,
  attemptId: string,
  signal: AbortSignal,
  fetchClaim: (url: string, init: RequestInit) => Promise<Response>,
) {
  const { id, runId, threadId, operation } = NativeCalendarRequest.parse(request);
  const { deviceKey, spaceId } = request as { deviceKey: unknown; spaceId: unknown };
  if (typeof deviceKey !== "string" || !deviceKey.startsWith(MAC_DEVICE_PREFIX)) return false;
  const origin = new URL(frameUrl).origin;
  const url = new URL("/rpc/threads/nativeCalendarClaim", origin).href;
  const started = performance.now();
  const response = await fetchClaim(url, {
    method: "POST",
    credentials: "include",
    redirect: "error",
    headers: {
      "content-type": "application/json",
      [NATIVE_DEVICE_HEADER]: "1",
      ...(typeof spaceId === "string" && spaceId ? { "x-rakazo-space-id": spaceId } : {}),
    },
    signal,
    body: JSON.stringify({ json: { id, runId, threadId, deviceKey, attemptId } }),
  });
  if (!response.ok) return false;
  const envelope: unknown = await response.json();
  if (!envelope || typeof envelope !== "object" || !("json" in envelope)) return false;
  const claim = NativeCalendarRequest.safeParse(envelope.json);
  return (
    claim.success &&
    claim.data.id === id &&
    claim.data.runId === runId &&
    claim.data.threadId === threadId &&
    claim.data.remainingMs > performance.now() - started &&
    isDeepStrictEqual(claim.data.operation, operation)
  );
}
