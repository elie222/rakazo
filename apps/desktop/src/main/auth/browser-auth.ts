import type { Server } from "node:http";
import { createServer } from "node:http";
import type { RakazoDesktopOAuthCallback, RakazoDesktopOAuthExpectation } from "@rakazo/contracts";
import { matchesOAuthCallbackIss, readOAuthCallbackIss } from "@rakazo/contracts";
import { t } from "../i18n.js";
import type { IpcHandler } from "../ipc/ipc.js";
import { LOOPBACK_HOSTS, mcpLoopbackRefusalFrom } from "./oauth-callback.js";

const MAX_ISSUER_LENGTH = 2048;

function parseBrowserAuthExpectation(raw: unknown): RakazoDesktopOAuthExpectation | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid sign-in expectation.");
  }
  const record = raw as Record<string, unknown>;
  const expectedIssuer = record.expectedIssuer;
  const issRequired = record.issRequired;
  if (
    expectedIssuer !== undefined &&
    (typeof expectedIssuer !== "string" ||
      expectedIssuer.length === 0 ||
      expectedIssuer.length > MAX_ISSUER_LENGTH)
  ) {
    throw new Error("Invalid sign-in expectation.");
  }
  if (issRequired !== undefined && typeof issRequired !== "boolean") {
    throw new Error("Invalid sign-in expectation.");
  }
  if (issRequired === true && expectedIssuer === undefined) {
    throw new Error("Invalid sign-in expectation.");
  }
  return {
    ...(expectedIssuer !== undefined ? { expectedIssuer } : {}),
    ...(issRequired !== undefined ? { issRequired } : {}),
  };
}

/** Native transport only: providers still own PKCE, token exchange and persistence. */
export async function openBrowserAuth(
  authorizationUrl: string,
  options: {
    signal: AbortSignal;
    openExternal: (url: string) => Promise<unknown>;
    onCallback: (callback: RakazoDesktopOAuthCallback) => void;
    onClose?: () => void;
    expectation?: RakazoDesktopOAuthExpectation;
  },
): Promise<void> {
  const url = new URL(authorizationUrl);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Sign-in requires an HTTPS URL.");
  }
  const redirect = url.searchParams.get("redirect_uri");
  const servers: Server[] = [];
  let closed = false;
  const close = () => {
    options.signal.removeEventListener("abort", close);
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
    if (!closed) {
      closed = true;
      options.onClose?.();
    }
  };
  options.signal.throwIfAborted();
  options.signal.addEventListener("abort", close, { once: true });
  try {
    if (redirect) {
      const callback = new URL(redirect);
      const state = url.searchParams.get("state");
      if (
        callback.protocol !== "http:" ||
        !LOOPBACK_HOSTS.has(callback.hostname) ||
        callback.username ||
        callback.password ||
        callback.search ||
        callback.hash ||
        !callback.port ||
        Number(callback.port) < 1024 ||
        !state
      ) {
        throw new Error("Sign-in requires a loopback redirect and state.");
      }
      let consumed = false;
      // localhost may resolve to either family; bind whichever is available.
      const hosts =
        callback.hostname === "localhost"
          ? ["127.0.0.1", "::1"]
          : [callback.hostname === "[::1]" ? "::1" : callback.hostname];
      for (const host of hosts) {
        options.signal.throwIfAborted();
        const server = createServer({ maxHeaderSize: 8192 }, (request, response) => {
          response.setHeader("Cache-Control", "no-store");
          response.setHeader("Content-Type", "text/plain; charset=utf-8");
          response.setHeader("Referrer-Policy", "no-referrer");
          response.setHeader(
            "Content-Security-Policy",
            "default-src 'none'; frame-ancestors 'none'",
          );
          if (!URL.canParse(request.url ?? "/", callback.origin)) {
            response.writeHead(400).end();
            return;
          }
          const target = new URL(request.url ?? "/", callback.origin);
          const code = target.searchParams.get("code");
          const issResult = readOAuthCallbackIss(target.searchParams);
          const checksIss =
            options.expectation !== undefined &&
            (options.expectation.expectedIssuer !== undefined ||
              options.expectation.issRequired === true);
          const issMatches =
            issResult.ok &&
            (!checksIss || matchesOAuthCallbackIss(issResult.iss, options.expectation!));
          const ours =
            !consumed &&
            request.method === "GET" &&
            request.headers.host === callback.host &&
            target.origin === callback.origin &&
            target.pathname === callback.pathname &&
            target.searchParams.getAll("state").length === 1 &&
            target.searchParams.get("state") === state &&
            target.searchParams.getAll("error").length <= 1 &&
            target.searchParams.getAll("error_description").length <= 1 &&
            issMatches;
          // The user declined at the provider: nothing will ever arrive, so stop listening.
          // Only verified `state` + `iss` refusals consume the listener.
          if (ours && mcpLoopbackRefusalFrom(target.href)) {
            consumed = true;
            response.end(t("You can close this tab and return to Rakazo."), close);
            return;
          }
          if (
            !ours ||
            target.searchParams.getAll("code").length !== 1 ||
            !code?.trim() ||
            target.searchParams.has("error") ||
            target.searchParams.has("error_description")
          ) {
            response.writeHead(400).end(t("Sign-in callback rejected. Return to Rakazo to retry."));
            return;
          }
          consumed = true;
          response.end(t("You can close this tab and return to Rakazo."), close);
          options.onCallback({
            code,
            state,
            ...(issResult.iss !== undefined ? { iss: issResult.iss } : {}),
          });
        });
        server.requestTimeout = 10_000;
        server.headersTimeout = 10_000;
        try {
          await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(Number(callback.port), host, () => {
              // Cancellation may have happened while listen was resolving.
              if (options.signal.aborted) {
                close();
                reject(new Error("Sign-in cancelled."));
              } else resolve();
            });
          });
          servers.push(server);
        } catch (error) {
          server.close();
          server.closeAllConnections();
          const code = (error as NodeJS.ErrnoException).code;
          // Skip a disabled address family; still fail on conflicts like EADDRINUSE
          // so a localhost redirect cannot land on another process's listener.
          if (
            callback.hostname !== "localhost" ||
            (code !== "EAFNOSUPPORT" && code !== "EADDRNOTAVAIL")
          )
            throw error;
        }
      }
      if (servers.length === 0) {
        throw new Error("No loopback address is available.");
      }
    }
    options.signal.throwIfAborted();
    await options.openExternal(url.href);
    if (!redirect) close();
  } catch (error) {
    close();
    throw error;
  }
}

/**
 * The `desktop.oauth.open` and `desktop.oauth.cancel` handlers, sharing the sign-ins in flight.
 * `cancelAll` ends every one, as the app quits.
 */
export function createBrowserAuthHandlers(openExternal: (url: string) => Promise<unknown>) {
  const attempts = new Map<string, AbortController>();
  const open: IpcHandler<"desktop.oauth.open"> = async (event, url, rawExpectation) => {
    if (typeof url !== "string" || url.length > 16_384) throw new Error("Invalid sign-in request.");
    const expectation = parseBrowserAuthExpectation(rawExpectation);
    if (attempts.has(url) || attempts.size >= 8) {
      throw new Error(t("A sign-in attempt is already active. Cancel it and retry."));
    }
    const controller = new AbortController();
    attempts.set(url, controller);
    const stop = () => controller.abort();
    const expiry = setTimeout(stop, 10 * 60_000);
    expiry.unref();
    event.sender.once("destroyed", stop);
    event.sender.once("did-navigate", stop);
    controller.signal.addEventListener(
      "abort",
      () => {
        clearTimeout(expiry);
        event.sender.removeListener("destroyed", stop);
        event.sender.removeListener("did-navigate", stop);
        if (attempts.get(url) === controller) attempts.delete(url);
      },
      { once: true },
    );
    try {
      await openBrowserAuth(url, {
        signal: controller.signal,
        onClose: stop,
        openExternal,
        expectation,
        onCallback: (callback) => {
          if (!event.sender.isDestroyed()) event.sender.send("desktop.oauth.callback", callback);
        },
      });
    } catch {
      controller.abort();
      throw new Error(t("Could not open browser sign-in. Close other sign-in attempts and retry."));
    }
  };
  const cancel: IpcHandler<"desktop.oauth.cancel"> = (_event, url) => {
    if (typeof url === "string") attempts.get(url)?.abort();
  };
  const cancelAll = () => {
    for (const attempt of attempts.values()) attempt.abort();
    attempts.clear();
  };
  return { open, cancel, cancelAll };
}
