import { DESKTOP_MCP_OAUTH_STATE_PREFIX } from "@rakazo/contracts";
import { isBotChatRouteId, isReservedAppSegment } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { BrowserWindow } from "electron";
import { sessionPartitionForServerUrl } from "../setup/setup-config.js";
import { isOfflineRecovering } from "./offline-recovery.js";

export const DEEP_LINK_SCHEME = "rakazo";

const BOT_LINK = /^rakazo:\/\/app\/([^/?#]+)(?:[?#].*)?$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject raw controls before URL normalization.
const CONTROL_OR_WHITESPACE = /[\u0000-\u0020\u007f\s]/u;

export type ParsedDeepLink = {
  botId: string;
  pageServer?: string;
  search: string;
  hash: string;
};

/** A single sign-on the browser finished: the page to open, the provider's refusal, and the one-time code to swap for the session. */
export type ParsedSsoLink = {
  nonce: string;
  returnTo: string;
  error: string | null;
  code: string | null;
};

/** An MCP OAuth sign-in the browser finished: the session state and either a code or refusal. */
export type ParsedMcpOAuthLink = {
  state: string;
  code: string | null;
};

// Windows can add a root slash when launching the protocol handler.
const SSO_LINK = /^rakazo:\/\/sso\/?(?:[?#].*)?$/i;
const MCP_OAUTH_LINK = /^rakazo:\/\/mcp-oauth\/?(?:[?#].*)?$/i;
const SSO_NONCE = /^[a-zA-Z0-9_-]{1,64}$/;
const SSO_CODE = /^[a-zA-Z0-9_-]{1,128}$/;

/** Match the raw address before URL parsing can normalize path segments. */
export function parseDeepLink(raw: string): ParsedDeepLink | null {
  if (CONTROL_OR_WHITESPACE.test(raw)) return null;
  const botId = BOT_LINK.exec(raw)?.[1];
  if (botId === undefined || !isBotChatRouteId(botId) || isReservedAppSegment(botId.toLowerCase()))
    return null;
  const url = new URL(raw);
  const pageServer = url.searchParams.get("rkPageServer");
  if (pageServer === null) return { botId, search: url.search, hash: url.hash };
  if (!pageServer || !url.searchParams.get("page")) return null;
  url.searchParams.delete("rkPageServer");
  return { botId, pageServer, search: url.search, hash: url.hash };
}

export function pageAppDeepLink(server: string, botId: string, pageId: string) {
  const url = new URL(`rakazo://app/${encodeURIComponent(botId)}`);
  url.searchParams.set("page", pageId);
  url.searchParams.set("rkPageServer", sessionPartitionForServerUrl(server) ?? "");
  return url.href;
}

/** Extracts the last valid `rakazo://` deep link from process/second-instance arguments. */
export function extractDeepLinkFromArgv(argv: readonly string[]): ParsedDeepLink | null {
  return lastLink(argv, parseDeepLink);
}

/** Match the raw address before URL parsing can normalize path segments. */
export function parseSsoLink(raw: string): ParsedSsoLink | null {
  if (CONTROL_OR_WHITESPACE.test(raw) || !SSO_LINK.test(raw)) return null;
  const { searchParams } = new URL(raw);
  const nonce = searchParams.get("nonce");
  const returnTo = searchParams.get("returnTo");
  if (!nonce || !SSO_NONCE.test(nonce) || !returnTo) return null;
  const code = searchParams.get("code");
  return {
    nonce,
    returnTo,
    error: searchParams.get("error"),
    code: code !== null && SSO_CODE.test(code) ? code : null,
  };
}

/** Extracts the last valid `rakazo://sso` return from process/second-instance arguments. */
export function extractSsoLinkFromArgv(argv: readonly string[]): ParsedSsoLink | null {
  return lastLink(argv, parseSsoLink);
}

/** Match the raw address before URL parsing can normalize path segments. */
export function parseMcpOAuthLink(raw: string): ParsedMcpOAuthLink | null {
  if (CONTROL_OR_WHITESPACE.test(raw) || !MCP_OAUTH_LINK.test(raw)) return null;
  const { searchParams } = new URL(raw);
  if (searchParams.getAll("state").length !== 1) return null;
  const state = searchParams.get("state")?.trim();
  if (!state?.startsWith(DESKTOP_MCP_OAUTH_STATE_PREFIX)) return null;
  const codes = searchParams.getAll("code");
  if (codes.length > 1) return null;
  const code = codes[0]?.trim();
  if (code) return searchParams.has("error") ? null : { state, code };
  return searchParams.get("error")?.trim() ? { state, code: null } : null;
}

/** Extracts the last valid `rakazo://mcp-oauth` return from process/second-instance arguments. */
export function extractMcpOAuthLinkFromArgv(argv: readonly string[]): ParsedMcpOAuthLink | null {
  return lastLink(argv, parseMcpOAuthLink);
}

function lastLink<T>(argv: readonly string[], parse: (raw: string) => T | null): T | null {
  for (let i = argv.length - 1; i >= 0; i--) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const parsed = parse(arg);
    if (parsed !== null) return parsed;
  }
  return null;
}

/**
 * Resolves a parsed deep link against the already-configured server origin.
 * A deep link never chooses or changes the target server origin.
 */
export function resolveDeepLinkTarget(
  deepLink: ParsedDeepLink,
  currentTargetUrl: string | null,
): string | null {
  if (currentTargetUrl === null) return null;

  const base = URL.parse(currentTargetUrl);
  if (base === null || (base.protocol !== "http:" && base.protocol !== "https:")) return null;

  if (deepLink.pageServer && sessionPartitionForServerUrl(base.origin) !== deepLink.pageServer)
    return null;
  const target = new URL(base.origin);
  target.pathname = `/app/${deepLink.botId}`;
  target.search = deepLink.search;
  target.hash = deepLink.hash;
  return target.href;
}

function isNavigationAbort(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, errno } = error as { code?: unknown; errno?: unknown };
  return code === "ERR_ABORTED" || errno === -3;
}

/** Navigates the existing app window in place while preserving its session and partition. */
export function navigateWindowToDeepLink(
  win: BrowserWindow,
  deepLink: ParsedDeepLink,
  currentTargetUrl: string | null,
): boolean {
  if (win.isDestroyed() || isOfflineRecovering(win)) return false;
  const targetUrl = resolveDeepLinkTarget(deepLink, currentTargetUrl);
  if (targetUrl === null) return false;
  const contents = win.webContents;
  if (contents.getURL() === targetUrl && !contents.isLoadingMainFrame()) return true;
  void bestEffort(
    "navigate to desktop deep link",
    contents.loadURL(targetUrl).catch((error: unknown) => {
      if (isNavigationAbort(error)) return;
      throw error;
    }),
  );
  return true;
}
