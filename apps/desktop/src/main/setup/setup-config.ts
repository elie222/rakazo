import { createHash } from "node:crypto";
import type { DesktopSetup, DesktopStackProbeResponse } from "@rakazo/contracts";
import { parseServerHeaders } from "@rakazo/contracts";
import { isLoopbackHost, normalizeServerUrl } from "@rakazo/contracts/network-host";
import { isAbortError, isTimeoutError } from "@rakazo/core";
import { t } from "../i18n.js";

/** Managed desktop origin; development keeps its usual web/API ports. */
export const DEFAULT_LOCAL_WEB_URL = "http://127.0.0.1:45173";
/** Hosted Rakazo; setup saves it as an `existing` server so it opens like any other. */
export const RAKAZO_CLOUD_URL = "https://app.rakazo.com";
export const PROBE_RESPONSE_LIMIT_BYTES = 64 * 1024;

export { normalizeServerUrl } from "@rakazo/contracts/network-host";

export const SETUP_FILE_NAME = "setup.json";

export type StartupTarget =
  | { kind: "app"; url: string; source: "env" | "saved" | "cloud" }
  | { kind: "setup" };

/**
 * Managed ("new") setups may only open the configured local stack origin.
 * A saved or IPC URL that normalizes to a different loopback host/port is rejected.
 */
export function managedLocalOpenUrl(requestedUrl: string, localWebUrl: string): string | null {
  const managed = normalizeServerUrl(localWebUrl);
  const requested = normalizeServerUrl(requestedUrl);
  if (managed === null || requested === null || requested !== managed) return null;
  return managed;
}

/**
 * A loopback spelling of the managed origin: the same scheme and effective port on a loopback
 * host, while the managed origin is loopback too. It is only a candidate. Another server can
 * listen on another loopback address, so the stack itself must confirm that it answers there.
 * The managed origin is not its own alias; `managedLocalOpenUrl` matches that exactly.
 */
export function isLoopbackAliasOfManagedStack(requestedUrl: string, localWebUrl: string): boolean {
  const managed = normalizeServerUrl(localWebUrl);
  const requested = normalizeServerUrl(requestedUrl);
  if (managed === null || requested === null || requested === managed) return false;
  const managedUrl = new URL(managed);
  const targetUrl = new URL(requested);
  return (
    targetUrl.protocol === managedUrl.protocol &&
    effectivePort(targetUrl) === effectivePort(managedUrl) &&
    isLoopbackHost(targetUrl.hostname) &&
    isLoopbackHost(managedUrl.hostname)
  );
}

/** Explicit port, or the scheme's default when the URL omits one. */
function effectivePort(url: URL): string {
  if (url.port !== "") return url.port;
  return url.protocol === "https:" ? "443" : "80";
}

/**
 * The private managed-stack token may travel over HTTPS anywhere, or over HTTP
 * only to loopback. Private-network and .local HTTP stay cleartext on a LAN, so
 * they must not receive the token.
 */
export function maySendDesktopStackToken(serverUrl: string): boolean {
  try {
    const url = new URL(serverUrl);
    if (url.protocol === "https:") return true;
    if (url.protocol === "http:") return isLoopbackHost(url.hostname);
    return false;
  } catch {
    return false;
  }
}

/** Validates an untrusted value (saved file or IPC payload) into a usable setup. */
export function parseSetupInput(value: unknown): DesktopSetup | null {
  if (typeof value !== "object" || value === null) return null;

  const { mode, serverUrl, headers } = value as Record<string, unknown>;
  if (mode !== "new" && mode !== "existing") return null;
  if (typeof serverUrl !== "string") return null;

  const normalized = normalizeServerUrl(serverUrl);
  if (normalized === null) return null;
  if (mode === "new" && !isLoopbackHost(new URL(normalized).hostname)) return null;
  if (headers === undefined) return { mode, serverUrl: normalized };
  const parsed = parseServerHeaders(headers);
  if (parsed === null || (mode === "new" && Object.keys(parsed).length > 0)) return null;
  return Object.keys(parsed).length > 0
    ? { mode, serverUrl: normalized, headers: parsed }
    : { mode, serverUrl: normalized };
}

/** Configured headers for a request to the saved server, including its websockets; none elsewhere. */
export function serverHeadersFor(url: string, setup: DesktopSetup | null): Record<string, string> {
  if (!setup?.headers) return {};
  try {
    const target = new URL(url);
    if (target.protocol === "ws:") target.protocol = "http:";
    if (target.protocol === "wss:") target.protocol = "https:";
    return target.origin === new URL(setup.serverUrl).origin ? setup.headers : {};
  } catch {
    return {};
  }
}

export function parseStoredSetup(raw: string): DesktopSetup | null {
  try {
    return parseSetupInput(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** How many servers besides the current one the app menu offers to switch back to. */
export const MAX_SAVED_SERVERS = 5;

/**
 * The servers used before the current one, most recent first. A file written before the list
 * existed has none; an entry that is not a usable setup is dropped.
 */
export function parseStoredServers(raw: string): DesktopSetup[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  const current = parseSetupInput(value);
  const listed = (value as { servers?: unknown } | null)?.servers;
  if (current === null || !Array.isArray(listed)) return [];
  const servers = listed
    .map(parseSetupInput)
    .filter((server): server is DesktopSetup => server !== null);
  return serversAfterSwitch(null, servers, current);
}

/**
 * The list after switching from `left` to `entered`: the server left goes first. This computer is
 * never listed: returning to it may need its stack started, which only setup does.
 */
export function serversAfterSwitch(
  left: DesktopSetup | null,
  servers: readonly DesktopSetup[],
  entered: DesktopSetup,
): DesktopSetup[] {
  return [...(left === null ? [] : [left]), ...servers]
    .filter(
      (server, index, all) =>
        server.mode === "existing" &&
        server.serverUrl !== entered.serverUrl &&
        all.findIndex((other) => other.serverUrl === server.serverUrl) === index,
    )
    .slice(0, MAX_SAVED_SERVERS);
}

export function serializeSetup(setup: DesktopSetup, servers: readonly DesktopSetup[] = []): string {
  return `${JSON.stringify(servers.length > 0 ? { ...setup, servers } : setup, null, 2)}\n`;
}

/**
 * Decides between the setup window and the app window. A first launch opens Rakazo
 * Cloud; other servers are a choice made from setup later. An explicit
 * `RAKAZO_WEB_URL` still wins over saved configuration so test and performance
 * harnesses can point the shell anywhere without touching a user's real setup.
 */
export function resolveStartupTarget(input: {
  envUrl?: string;
  saved?: DesktopSetup | null;
  /** A setup file exists, whether or not it could be read into `saved`. */
  hasSetupFile?: boolean;
  forceSetup?: boolean;
}): StartupTarget {
  if (input.forceSetup === true) return { kind: "setup" };

  const envUrl = input.envUrl?.trim();
  if (envUrl !== undefined && envUrl !== "") return { kind: "app", url: envUrl, source: "env" };

  if (input.saved != null) {
    const saved = parseSetupInput(input.saved);
    if (saved !== null) return { kind: "app", url: saved.serverUrl, source: "saved" };
    return { kind: "setup" };
  }
  // An earlier choice that cannot be read must be made again, never replaced by Cloud.
  if (input.hasSetupFile === true) return { kind: "setup" };
  return { kind: "app", url: RAKAZO_CLOUD_URL, source: "cloud" };
}

/** Turns a network failure into something a person can act on. */
export function probeFailureMessage(error: unknown): string {
  if (isTimeoutError(error) || isAbortError(error)) {
    return t("Timed out reaching that address.");
  }

  const detail = error instanceof Error ? error.message : String(error);
  if (detail.includes("CONNECTION_REFUSED") || detail.includes("ECONNREFUSED")) {
    return t("Nothing is listening at that address yet.");
  }
  if (detail.includes("NAME_NOT_RESOLVED") || detail.includes("ENOTFOUND")) {
    return t("That host could not be found.");
  }
  if (detail.includes("CERT_") || detail.includes("SSL")) {
    return t("The server's HTTPS certificate was rejected.");
  }
  return t("Could not reach that address.");
}

/** Packaged shell overlays its web bundle only on the managed loopback stack. */
export function servesBundledRenderer(targetUrl: string, managedLocalStack: boolean): boolean {
  try {
    if (!managedLocalStack) return false;
    const url = new URL(targetUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return isLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}

/** Each Rakazo origin gets its own persistent cookie and storage partition. */
export function sessionPartitionForServerUrl(targetUrl: string): string | null {
  try {
    const url = new URL(targetUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const digest = createHash("sha256").update(url.origin).digest("hex").slice(0, 24);
    return `persist:rakazo-${digest}`;
  } catch {
    return null;
  }
}

/** Never include a checkout URL in errors or logs. */
export async function openCheckout(target: unknown, launch: (url: string) => Promise<void>) {
  if (typeof target !== "string") return false;
  try {
    const url = new URL(target);
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
    await launch(url.href);
    return true;
  } catch {
    return false;
  }
}

const SAFE_SMS_URL = /^sms:\+[1-9]\d{6,14}(?:\?&?body=[A-Za-z0-9%._-]+)?$/;

/** External pages and strict E.164 SMS drafts open via the OS, never in a privileged Electron window. */
export function safeExternalUrl(targetUrl: string): string | null {
  if (SAFE_SMS_URL.test(targetUrl)) return targetUrl;
  try {
    const url = new URL(targetUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function isRakazoHealth(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const json = (value as { json?: unknown }).json;
  return (
    typeof json === "object" &&
    json !== null &&
    (json as { ok?: unknown }).ok === true &&
    typeof (json as { version?: unknown }).version === "string"
  );
}

export function desktopStackImageTag(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const { ok, imageTag } = value as Partial<DesktopStackProbeResponse>;
  return ok === true && typeof imageTag === "string" && imageTag !== "" ? imageTag : null;
}

/** Reads a small probe response without letting an untrusted stream stall on cleanup. */
export async function readProbeJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > PROBE_RESPONSE_LIMIT_BYTES) {
    cancelProbeBody(response.body);
    return null;
  }
  if (response.body === null) return null;

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PROBE_RESPONSE_LIMIT_BYTES) {
        cancelProbeBody(reader);
        return null;
      }
      chunks.push(value);
    }
  } catch (error) {
    cancelProbeBody(reader);
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // already cancelled or released
    }
  }

  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
}

function cancelProbeBody(
  body: ReadableStream<Uint8Array> | ReadableStreamDefaultReader<Uint8Array> | null,
): void {
  try {
    void Promise.resolve(body?.cancel()).catch(() => undefined);
  } catch {
    // Probe cleanup is best-effort.
  }
}
