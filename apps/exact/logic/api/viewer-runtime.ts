import type { Store } from "../../app.contract.d.ts";
import { ApiError, rethrowBake, serverBase } from "./client.ts";

const RUNTIME_TIMEOUT_MS = 15_000;

type Runtime = { url: string; text: string; etag: string | null; pending?: Promise<string> };

/** The sandbox inlines this script. Revalidate it when a document needs a fresh copy. */
export function viewerRuntime(path: string, failure: string) {
  let kept: Runtime | undefined;
  return (store: Store): Promise<string> => {
    const url = `${serverBase(store)}${path}`;
    const runtime = kept?.url === url ? kept : { url, text: "", etag: null };
    kept = runtime;
    runtime.pending ??= load(runtime, failure).finally(() => {
      runtime.pending = undefined;
    });
    return runtime.pending;
  };
}

async function load(runtime: Runtime, failure: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(runtime.url, {
      headers: runtime.etag ? { "if-none-match": runtime.etag } : {},
      exactTimeout: RUNTIME_TIMEOUT_MS,
    });
  } catch (error) {
    rethrowBake(error);
    throw new ApiError("Can’t reach the server.", 0, "UNREACHABLE");
  }
  if (response.status === 304 && runtime.etag) return runtime.text;
  if (!response.ok) throw new ApiError(failure, response.status, "");
  runtime.text = await response.text();
  runtime.etag = response.headers.get("etag");
  return runtime.text;
}
