import { readFile } from "node:fs/promises";
import path from "node:path";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { ContractRouterClient } from "@orpc/contract";
import type { AppContract } from "@rakazo/contracts";
import { CLIENT_BUILD_HEADER, formatClientBuild, isBuildId } from "@rakazo/contracts/client-build";
import {
  cancelResponseBody,
  isRetryableError,
  MAX_RPC_RESPONSE_BYTES,
  readResponseWithin,
  requestDeadline,
  withAbort,
} from "@rakazo/core";

let build: Promise<string | undefined> | undefined;

// The packaged renderer and this transport ship together. Dev has no build handshake.
function bundledBuild() {
  if (!process.resourcesPath) return;
  build ??= readFile(path.join(process.resourcesPath, "web", "build-id"), "utf8").then(
    (value) => {
      const id = value.trim();
      return isBuildId(id) ? formatClientBuild("web", id) : undefined;
    },
    () => undefined,
  );
  return build;
}

export async function scopedRequest(
  origin: string,
  spaceId?: string | null,
  expectedUserId?: string,
  original?: Headers,
): Promise<RequestInit> {
  const headers = Object.fromEntries(original ?? []);
  headers.origin = origin;
  if (spaceId) headers["x-rakazo-space-id"] = spaceId;
  if (expectedUserId !== undefined) headers["x-rakazo-expected-user-id"] = expectedUserId;
  const version = await bundledBuild();
  if (version) headers[CLIENT_BUILD_HEADER] = version;
  return { headers, credentials: "include", redirect: "error" };
}

// Bound both the fetch and the body read, including transports that ignore
// cancellation. Only one-shot reads use this deadline, never the live stream.
export async function readThread<T>(
  parent: AbortSignal,
  request: (options: { signal: AbortSignal; context: { maxBytes: number } }) => Promise<T>,
  maxBytes = MAX_RPC_RESPONSE_BYTES,
) {
  const deadline = requestDeadline(5000, "Menu bar chat read timed out", parent);
  const { signal } = deadline;
  try {
    signal.throwIfAborted();
    return await withAbort(request({ signal, context: { maxBytes } }), signal);
  } catch (error) {
    if (signal.aborted && !parent.aborted && isRetryableError(error))
      throw new DOMException(signal.reason.message, "TimeoutError");
    throw error;
  } finally {
    deadline.dispose();
  }
}

export function createMiniRpc(
  origin: string,
  fetch: (url: string, init: RequestInit) => Promise<Response>,
  spaceId?: string | null,
  expectedUserId?: string,
): ContractRouterClient<AppContract> {
  const url = new URL("/rpc", origin);
  return createORPCClient(
    new RPCLink<{ maxBytes?: number }>({
      url,
      async fetch(request, _init, { signal, context }) {
        // Pass bytes to Electron instead of replaying a Node request stream.
        // Return the original response so subscription events arrive as they are sent.
        const response = await fetch(request.url, {
          ...(await scopedRequest(url.origin, spaceId, expectedUserId, request.headers)),
          method: request.method,
          body: request.body ? await request.arrayBuffer() : undefined,
          signal,
        });
        if (context.maxBytes === undefined) return response;
        if (signal?.aborted) {
          cancelResponseBody(response);
          signal.throwIfAborted();
        }
        // Do not let a large error body turn a refusal into a retryable size limit.
        if (!response.ok && !isRetryableError(response)) {
          cancelResponseBody(response);
          throw Object.assign(new Error("Menu bar preview refused"), { status: response.status });
        }
        const bytes = await readResponseWithin(response, {
          maxBytes: context.maxBytes,
          tooLargeMessage: "Menu bar preview is too large",
          signal,
        });
        return new Response(Buffer.from(bytes), response);
      },
    }),
  );
}
