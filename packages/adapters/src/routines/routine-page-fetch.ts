import { ResponseTooLargeError } from "@rakazo/core";
import { urlSite } from "@rakazo/core/egress";
import { getLogger } from "@rakazo/logging";
import { isEgressRefused } from "../network/network-address.js";
import type { SafeWebFetchOptions } from "../web/web-ssrf.js";
import { fetchSafeWebBytes, WebHttpError } from "../web/web-ssrf.js";
import { httpFailureKind, RoutineWatchError, RoutineWatchRetry } from "./routine-watch-errors.js";

/**
 * Reads a public page, without a computer, cookies or credentials. Like an HTTPS watch, the
 * address never reaches an error or a log: it can carry a token. A redirect may move within the
 * site the watch was approved for, never to another one.
 */
export async function fetchWatchedPage(
  http: Pick<SafeWebFetchOptions, "fetch" | "resolveHostname"> | undefined,
  url: string,
  routineId: string,
  page: {
    name: "product page" | "web page";
    failureEvent: string;
    accept: string;
    truncate: boolean;
  },
): ReturnType<typeof fetchSafeWebBytes> {
  const site = urlSite(url);
  try {
    return await fetchSafeWebBytes(url, {
      ...http,
      allowedPorts: [443],
      timeoutMs: 15_000,
      maxBytes: 2_000_000,
      maxRedirects: 5,
      truncate: page.truncate,
      headers: { accept: page.accept },
      allowRedirect: (next) =>
        next.protocol === "https:" && Boolean(site) && urlSite(next.href) === site,
    });
  } catch (error) {
    if (error instanceof WebHttpError) {
      const message = `${page.name === "web page" ? "Web" : "Product"} page check returned status ${error.status}.`;
      if (error.status === 408 || error.status === 429 || error.status >= 500)
        throw new RoutineWatchRetry(message);
      throw new RoutineWatchError(message);
    }
    if (error instanceof ResponseTooLargeError)
      throw new RoutineWatchError(`The ${page.name} is too large to check.`);
    getLogger().warn(page.failureEvent, {
      "routine.id": routineId,
      "http.failure.kind": httpFailureKind(error),
    });
    if (isEgressRefused(error)) throw new RoutineWatchError(`Could not check the ${page.name}.`);
    throw new RoutineWatchRetry(`Could not check the ${page.name}.`);
  }
}
