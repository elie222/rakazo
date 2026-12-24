import type { DesktopReachability } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import { desktop } from "../desktop-state.js";
import { t, withDetail } from "../i18n.js";
import { PROBE_TIMEOUT_MS, ServerUnavailable, serverProbeSession } from "../windows/app-window.js";
import {
  isRakazoHealth,
  normalizeServerUrl,
  probeFailureMessage,
  readProbeJson,
  serverHeadersFor,
} from "./setup-config.js";

/** Verifies that an address answers Rakazo's health endpoint before setup saves or switches to it. */
export async function probeServer(
  rawUrl: string,
  signal?: AbortSignal,
  headers: Record<string, string> = {},
): Promise<DesktopReachability> {
  const url = normalizeServerUrl(rawUrl);
  if (url === null) return { ok: false, error: t("Enter a valid http:// or https:// address.") };
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  try {
    const response = await serverProbeSession().fetch(`${url}/rpc/health`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ json: {} }),
      cache: "no-store",
      credentials: "omit",
      redirect: "manual",
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        status: response.status,
        url,
        error: t("That address redirects elsewhere. Enter the final Rakazo server address."),
      };
    }
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        url,
        error: t("The server answered with HTTP {status}.", { status: response.status }),
      };
    }
    const health = await readProbeJson(response);
    if (!isRakazoHealth(health)) {
      return {
        ok: false,
        status: response.status,
        url,
        error: t("That address did not respond like a Rakazo server."),
      };
    }
    return { ok: true, status: response.status, url };
  } catch (error) {
    return { ok: false, url, error: probeFailureMessage(error) };
  }
}

export async function probeDocument(
  url: string,
  headers?: Record<string, string>,
  allowAuthChallenge = false,
): Promise<ServerUnavailable | null> {
  // Test/dev harnesses may load data: or file: documents; only probe real servers.
  if (!url.startsWith("http://") && !url.startsWith("https://")) return null;
  const requestHeaders = headers ?? serverHeadersFor(url, desktop.currentSetup);
  try {
    const response = await serverProbeSession().fetch(url, {
      method: "GET",
      ...(Object.keys(requestHeaders).length > 0 ? { headers: requestHeaders } : {}),
      // Follow redirects like the window will, so a destination that never answers times out too.
      redirect: "follow",
      cache: "no-store",
      credentials: "omit",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    // On offline reconnect, 401/403 lets the window try its own cookies.
    if (
      response.status >= 400 &&
      (!allowAuthChallenge || (response.status !== 401 && response.status !== 403))
    ) {
      return withDetail(
        new ServerUnavailable(`The server answered with HTTP ${response.status}.`),
        t("The server answered with HTTP {status}.", { status: response.status }),
      );
    }
    return null;
  } catch (error) {
    const detail = probeFailureMessage(error);
    return withDetail(new ServerUnavailable(detail), detail);
  }
}

/**
 * A server that accepts connections but never answers leaves the launch page loading forever with
 * nothing on screen. Checks the server under the probe deadline while that page loads.
 */
export async function assertReachableAtLaunch(url: string, loaded: Promise<unknown>) {
  const unreachable = await probeDocument(url, serverHeadersFor(url, desktop.currentSetup), true);
  if (unreachable === null) return;
  // The offline page replaces that load, which then rejects with nobody waiting on it.
  void bestEffort("abandon launch page load", loaded);
  throw unreachable;
}
