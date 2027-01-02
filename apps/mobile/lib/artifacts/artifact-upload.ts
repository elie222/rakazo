import type { RpcInput } from "@rakazo/contracts";
import { LEGACY_RPC_ATTACHMENT_MAX_BYTES } from "@rakazo/contracts";
import type { ArtifactUploadSource, ArtifactUploadTransport } from "@rakazo/core";
import {
  aiDataUsesForProcedure,
  isServerUnreachable,
  isUnreachableStatus,
  readBoundedJsonResponse,
  uploadArtifactBytes,
  withAbort,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { ApiRequestContext } from "../api/api";
import {
  aiConsentCoalesceKey,
  allowPromptedAiConsent,
  currentApiBase,
  httpError,
  noteServerReachable,
  requestError,
  rpc,
} from "../api/api";
import { ensureMobileRequestConsent } from "../api/request-consent";
import { fetchServer } from "../api/server-headers";
import { currentSessionGeneration } from "../api/session";
import { errorText } from "../api/user-error";

export type AttachmentUpload = RpcInput<"artifacts/create"> & { clientNonce: string };

const REPLY_TIMEOUT_MS = 60_000;
const MAX_REPLY_BYTES = 64 * 1024;

/**
 * Streams an attachment too large for `artifacts/create` to the upload routes. Null leaves it to
 * that call: a file it accepts, or a server older than the routes.
 */
export async function uploadLargeAttachment(
  file: AttachmentUpload,
  requestContext: () => Promise<ApiRequestContext>,
): Promise<{ id: string } | null> {
  const source = base64Source(file.contentBase64);
  if (source.size <= LEGACY_RPC_ATTACHMENT_MAX_BYTES) return null;
  const context = await requestContext();
  // The question `artifacts/create` asks before any byte leaves.
  await ensureMobileRequestConsent(
    rpc,
    allowPromptedAiConsent,
    "artifacts/create",
    file,
    aiDataUsesForProcedure("artifacts/create"),
    context,
    undefined,
    aiConsentCoalesceKey(context),
  );
  const { name, mimeType, clientNonce, expectedThreadId } = file;
  // The routes answer a 404 with `{ error }`; a bare one is a server without them.
  const missingRoute = new Error("No upload route");
  try {
    return await uploadArtifactBytes(
      file.groupId ? { groupId: file.groupId } : { botId: file.botId! },
      source,
      { name, mimeType, clientNonce, ...(expectedThreadId ? { expectedThreadId } : {}) },
      transport(context, missingRoute),
    );
  } catch (error) {
    if (error === missingRoute) return null;
    throw error;
  }
}

/** The bytes of a base64 string, decoded a slice at a time so the file is not also held decoded. */
export function base64Source(base64: string): ArtifactUploadSource {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return {
    size: Math.floor((base64.length * 3) / 4) - padding,
    slice(start, end) {
      // Four characters hold three bytes, so decoding begins at the group that holds `start`.
      const skip = start % 3;
      const binary = atob(base64.slice(((start - skip) / 3) * 4, Math.ceil(end / 3) * 4));
      const bytes = new Uint8Array(end - start);
      for (let index = 0; index < bytes.length; index += 1) {
        bytes[index] = binary.charCodeAt(skip + index);
      }
      return bytes;
    },
  };
}

/** Requests in one server and session, failing as `rpc` does so the outbox treats them alike. */
function transport(context: ApiRequestContext, missingRoute: Error): ArtifactUploadTransport {
  const current = () =>
    context.sessionGeneration === currentSessionGeneration() &&
    context.apiBase === currentApiBase();
  const tracked = async <T>(work: Promise<T>) => {
    try {
      return await work;
    } catch (error) {
      if (current() && isServerUnreachable(error)) noteServerReachable(false);
      throw error;
    }
  };
  return {
    async send(path, init, timeoutMs) {
      if (!current()) throw new Error("Session changed");
      const response = await tracked(
        within(timeoutMs, (signal) =>
          fetchServer(
            `${context.apiBase}${path}`,
            {
              ...init,
              headers: { origin: "rakazo://", ...context.headers, ...init.headers },
              signal,
            },
            context.apiBase,
          ),
        ),
      );
      // An answered cleanup would report the server back and retry the failed upload at once.
      if (current() && init.method !== "DELETE")
        noteServerReachable(!isUnreachableStatus(response.status));
      return response;
    },
    async read(response) {
      const body = await tracked(
        within(REPLY_TIMEOUT_MS, (signal) =>
          readBoundedJsonResponse<{ error?: unknown }>(response, MAX_REPLY_BYTES, signal).catch(
            (error: unknown) => {
              // A proxy, or a server without the route, can fail with a body that is not JSON.
              if (!response.ok && error instanceof SyntaxError) return { error: undefined };
              throw error;
            },
          ),
        ),
      );
      if (response.ok) return body;
      if (response.status === 404 && typeof body.error !== "string") throw missingRoute;
      throw httpError(errorText(typeof body.error === "string" ? body.error : ""), response);
    },
    bestEffort,
  };
}

/** `operation`, abandoned after `timeoutMs` with the `TimeoutError` the outbox queues a send for. */
async function within<T>(
  timeoutMs: number | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(
          () =>
            controller.abort(
              Object.defineProperty(new Error("Request timed out"), "name", {
                value: "TimeoutError",
              }),
            ),
          timeoutMs,
        );
  try {
    return await withAbort(operation(controller.signal), controller.signal);
  } catch (error) {
    throw requestError(error, controller.signal);
  } finally {
    clearTimeout(timer);
  }
}
