import { readJsonObjectWithin, requestDeadline, withAbort } from "@rakazo/core";
import { File, FileMode } from "expo-file-system";
import type { ApiRequestContext } from "../api/api";
import { httpError, requestError } from "../api/api";
import { fetchServer } from "../api/server-headers";
import { errorText } from "../api/user-error";
import type { MobileArtifactTarget } from "./artifact-open";
import { ARTIFACT_DOWNLOAD_TIMEOUT_MS } from "./artifacts";

/**
 * Streams an artifact's bytes to `file`, so the server's upload limit bounds its size rather than
 * the RPC response limit. `file` is only replaced once every byte has arrived.
 *
 * False when the server answers 404: an older one has no such route, and the RPC read the caller
 * falls back to reports a file that is really gone.
 */
export async function downloadArtifactBytes(
  context: ApiRequestContext,
  artifactId: string,
  file: File,
  { target, signal }: { target?: MobileArtifactTarget; signal?: AbortSignal } = {},
): Promise<boolean> {
  const request = new AbortController();
  // Each wait has its own budget, so a large file may take as long as its bytes keep arriving.
  const wait = async <T>(operation: Promise<T>): Promise<T> => {
    const deadline = requestDeadline(ARTIFACT_DOWNLOAD_TIMEOUT_MS, "Request timed out", signal);
    try {
      return await withAbort(operation, deadline.signal);
    } catch (error) {
      throw requestError(error, deadline.signal);
    } finally {
      deadline.dispose();
    }
  };
  const query = target ? `?${new URLSearchParams(target)}` : "";
  const partial = new File(
    file.parentDirectory,
    `${file.name}.${Math.random().toString(36).slice(2)}.part`,
  );
  try {
    const response = await wait(
      fetchServer(
        `${context.apiBase}/api/artifacts/${encodeURIComponent(artifactId)}${query}`,
        { headers: { origin: "rakazo://", ...context.headers }, signal: request.signal },
        context.apiBase,
      ),
    );
    if (response.status === 404) {
      request.abort();
      return false;
    }
    if (!response.ok) {
      const body = await wait(
        readJsonObjectWithin<{ error: unknown }>(response, {
          maxBytes: 64 * 1024,
          tooLargeMessage: "Error response is too large",
        }),
      );
      throw httpError(errorText(typeof body.error === "string" ? body.error : ""), response);
    }
    partial.create();
    const handle = partial.open(FileMode.WriteOnly);
    try {
      const reader = response.body?.getReader();
      while (reader) {
        const { done, value } = await wait(reader.read());
        if (done) break;
        await handle.writeBytes(value);
      }
    } finally {
      handle.close();
    }
    signal?.throwIfAborted();
    partial.moveSync(file, { overwrite: true });
    return true;
  } catch (error) {
    request.abort();
    if (partial.exists) partial.delete();
    throw error;
  }
}
