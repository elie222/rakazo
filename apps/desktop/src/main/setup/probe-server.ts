import type { DesktopReachability } from "@rakazo/contracts";
import { t } from "../i18n.js";
import { PROBE_TIMEOUT_MS, serverProbeSession } from "../windows/app-window.js";
import {
  isRakazoHealth,
  normalizeServerUrl,
  probeFailureMessage,
  readProbeJson,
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
