import type { RoutineWatch } from "@rakazo/contracts";
import { isBlockedHostname, isRoutineWatchHttpsUrl } from "@rakazo/contracts";
import { getLogger } from "@rakazo/logging";
import { isEgressRefused } from "../network/network-address.js";
import { htmlTextLines } from "../providers/web/keyless-http/keyless-http-web.js";
import { fetchSafeHttpRequest } from "../web/web-ssrf.js";
import type { RoutineWatchDeps } from "./routine-watch.js";
import { httpFailureKind, RoutineWatchError, RoutineWatchRetry } from "./routine-watch-errors.js";
import type { Reading } from "./routine-watch-reading.js";
import { readJsonItems, sha256, stableStringify } from "./routine-watch-reading.js";

const HTTP_WATCH_BYTES = 1_000_000;

/** A structured public GET, never a shell command or an authenticated server session. */
export async function readHttp(
  deps: RoutineWatchDeps,
  watch: Extract<RoutineWatch, { kind: "http" }>,
  routineId: string,
): Promise<Reading> {
  let response: Awaited<ReturnType<typeof fetchSafeHttpRequest>>;
  try {
    response = await fetchSafeHttpRequest(
      watch.url,
      { method: "GET" },
      {
        ...deps.http,
        allowedPorts: [443],
        timeoutMs: 15_000,
        maxBytes: HTTP_WATCH_BYTES,
      },
    );
  } catch (error) {
    getLogger().warn("routine.http_check_failed", {
      "routine.id": routineId,
      "http.failure.kind": httpFailureKind(error),
    });
    // Keep destination refusals permanent even when the transport wraps one in its cause.
    if (isEgressRefused(error)) throw new RoutineWatchError("Could not check the HTTPS endpoint.");
    // Never expose a transport error's URL; it can carry a token in its path or query.
    throw new RoutineWatchRetry("Could not check the HTTPS endpoint.");
  }
  if (response.status === 408 || response.status === 429 || response.status >= 500)
    throw new RoutineWatchRetry(`HTTPS check returned status ${response.status}.`);
  if (response.status < 200 || response.status >= 300)
    throw new RoutineWatchError(`HTTPS check returned status ${response.status}.`);
  if (response.truncated) throw new RoutineWatchError("HTTPS check response is too large.");
  const text = new TextDecoder().decode(response.body);
  const type = response.headers.get("content-type") ?? "";
  return httpReading(text, watch, /^(?:text\/html|application\/xhtml\+xml)\b/i.test(type));
}

function httpReading(text: string, watch: RoutineWatch, isPage = false): Reading {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    if (watch.track) throw new RoutineWatchError("Tracked HTTP fields require a JSON response.");
    // Markup such as a script nonce changes on every load, so a web page counts by its text.
    const pageText = isPage ? htmlTextLines(text) : "";
    return { fingerprint: sha256(pageText || text), detail: null, ...(pageText && { pageText }) };
  }
  // Bound recursion in the shared JSON comparators before handing them external data.
  const pending = [{ value: data, depth: 0 }];
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (value === null || typeof value !== "object") continue;
    if (depth > 64) throw new RoutineWatchError("HTTPS check JSON is too deeply nested.");
    for (const child of Object.values(value)) {
      if (child !== null && typeof child === "object")
        pending.push({ value: child, depth: depth + 1 });
    }
  }
  // Store only a fingerprint: endpoint data must not become trusted instructions or internal tool output.
  const fingerprint = watch.track
    ? readJsonItems(data, watch.track).fingerprint
    : sha256(stableStringify(data));
  return { fingerprint, detail: null };
}

// Inventory only. A literal URL cannot establish equivalent credentials, DNS,
// redirects or exit behavior. Never use this classification to execute a request.
export function computerWatchProfile(watch: RoutineWatch, native: boolean, credentials: boolean) {
  if (watch.kind === "files") return "workspace_files";
  if (native) return "native_shell";
  if (credentials) return "vault_environment";
  const command = watch.kind === "command" ? watch.command : "";
  const [program, ...args] = command.split(/[ \t]+/);
  if (program !== "curl") {
    if (
      program?.startsWith("./") ||
      (["node", "python", "python3", "bash", "sh"].includes(program ?? "") &&
        args[0] &&
        !args[0].startsWith("-"))
    )
      return "script";
    return "other_command";
  }
  const url = args.pop();
  if (
    !url ||
    !args.every((flag) => /^-[fsS]+$/.test(flag)) ||
    !/^https:\/\/[a-zA-Z0-9._~%/-]+$/.test(url) ||
    !isRoutineWatchHttpsUrl(url)
  )
    return "other_command";
  const host = new URL(url).hostname;
  return host.includes(".") && !isBlockedHostname(host) ? "literal_https_get" : "other_command";
}

// Compare the existing output once, without a second request or state write.
// Matching fingerprints alone do not establish equivalent notifications.
export function observeHttpReading(
  routineId: string,
  watch: RoutineWatch,
  stdout: string,
  reading: Reading,
) {
  let comparison: "match" | "different" | "unsupported" = "unsupported";
  if (Buffer.byteLength(stdout) <= HTTP_WATCH_BYTES) {
    try {
      comparison =
        httpReading(stdout, watch).fingerprint === reading.fingerprint ? "match" : "different";
    } catch {
      // A stricter HTTP parser must never fail the original command watch.
    }
  }
  getLogger().info("routine.watch_http_comparison", {
    "routine.id": routineId,
    comparison,
    tracked: Boolean(watch.track),
    hasDetail: Boolean(reading.detail),
  });
}
