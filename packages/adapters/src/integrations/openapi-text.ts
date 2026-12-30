import { ConnectionSetupError } from "@rakazo/contracts";
import { cancelResponseBody } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { parse as parseYaml } from "yaml";
import type { RemoteTransportDependencies, RemoteUrlPolicy } from "../mcp/remote-mcp.js";
import { createSafeRemoteFetch } from "../mcp/remote-mcp.js";
import { readBoundedText } from "./connector-http.js";
import { combineSignals } from "./connector-safety.js";

type DocumentRequest = { url: URL; headers: Record<string, string> };

/** The document's host need not be the API's, so it gets the credential only when it asks. */
export async function loadOpenApiDocument(
  open: DocumentRequest,
  keyed: DocumentRequest | undefined,
  signal?: AbortSignal,
  remote: RemoteTransportDependencies & RemoteUrlPolicy = {},
): Promise<Record<string, unknown>> {
  const safeFetch = createSafeRemoteFetch(remote.fetch, remote.resolveHostname, remote);
  const deadline = combineSignals(signal, AbortSignal.timeout(15_000));
  const send = ({ url, headers }: DocumentRequest) => safeFetch(url, { headers, signal: deadline });
  try {
    let response = await send(open);
    if (keyed && (response.status === 401 || response.status === 403)) {
      cancelResponseBody(response);
      response = await send(keyed);
    }
    if (!response.ok) {
      cancelResponseBody(response);
      throw new ConnectionSetupError(`OpenAPI document returned HTTP ${response.status}`);
    }
    const size = Number(response.headers.get("content-length") ?? 0);
    if (size > 2_000_000) {
      cancelResponseBody(response);
      throw new ConnectionSetupError("OpenAPI document is too large");
    }
    const { text, truncated } = await readBoundedText(response, 2_000_000);
    if (truncated) throw new ConnectionSetupError("OpenAPI document is too large");
    return parseOpenApiText(text);
  } finally {
    await bestEffort("close OpenAPI document fetch", safeFetch.close());
  }
}

/** OpenAPI documents may be published as JSON or YAML; JSON is tried first. */
function parseOpenApiText(text: string): Record<string, unknown> {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    try {
      // Without duplicate-key checks large mappings parse in linear time; the last key wins, as
      // with JSON.parse. Warnings would print document excerpts outside the logger.
      const parsed: unknown = parseYaml(text, { uniqueKeys: false, logLevel: "error" });
      // An anchor that refers to its own ancestor parses into a circular object.
      document = isCircular(parsed) ? undefined : parsed;
    } catch {
      document = undefined;
    }
  }
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new ConnectionSetupError("OpenAPI document is not valid JSON or YAML");
  }
  return document as Record<string, unknown>;
}

/** Iterative depth-first walk; shared (non-circular) nodes are visited once. */
function isCircular(root: unknown): boolean {
  const open = new Set<object>();
  const finished = new Set<object>();
  const stack: Array<[object, Iterator<unknown>]> = [];
  const enter = (value: unknown): boolean => {
    if (!value || typeof value !== "object" || finished.has(value)) return false;
    if (open.has(value)) return true;
    open.add(value);
    stack.push([value, Object.values(value)[Symbol.iterator]()]);
    return false;
  };
  if (enter(root)) return true;
  while (stack.length > 0) {
    const [node, children] = stack[stack.length - 1]!;
    const next = children.next();
    if (!next.done) {
      if (enter(next.value)) return true;
      continue;
    }
    stack.pop();
    open.delete(node);
    finished.add(node);
  }
  return false;
}
