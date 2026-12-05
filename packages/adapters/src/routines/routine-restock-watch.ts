import type { RestockObservation, RoutineWatchState } from "@rakazo/contracts";
import { urlSite } from "@rakazo/core/egress";
import { getLogger } from "@rakazo/logging";
import { isEgressRefused } from "../network/network-address.js";
import type { SafeWebFetchOptions } from "../web/web-ssrf.js";
import { decodeWebText, fetchSafeWebBytes, WebHttpError } from "../web/web-ssrf.js";
import { readRestockPage } from "./routine-restock-page.js";
import { httpFailureKind, RoutineWatchError, RoutineWatchRetry } from "./routine-watch-errors.js";
import { sha256, stableStringify } from "./routine-watch-reading.js";

/**
 * Reads a public product page, without a computer, cookies or credentials. Like an HTTPS watch,
 * the address never reaches an error or a log: it can carry a token. A redirect may move within
 * the site the watch was approved for, never to another one.
 */
export async function checkRestockPage(
  http: Pick<SafeWebFetchOptions, "fetch" | "resolveHostname"> | undefined,
  watch: { url?: string; variant?: string },
  routineId: string,
): Promise<RestockObservation> {
  const site = urlSite(watch.url!);
  let response: Awaited<ReturnType<typeof fetchSafeWebBytes>>;
  try {
    response = await fetchSafeWebBytes(watch.url!, {
      ...http,
      allowedPorts: [443],
      timeoutMs: 15_000,
      maxBytes: 2_000_000,
      maxRedirects: 5,
      truncate: true,
      headers: { accept: "text/html,application/xhtml+xml,application/json;q=0.9" },
      allowRedirect: (next) =>
        next.protocol === "https:" && Boolean(site) && urlSite(next.href) === site,
    });
  } catch (error) {
    if (error instanceof WebHttpError) {
      const message = `Product page check returned status ${error.status}.`;
      if (error.status === 408 || error.status === 429 || error.status >= 500)
        throw new RoutineWatchRetry(message);
      throw new RoutineWatchError(message);
    }
    getLogger().warn("routine.restock_check_failed", {
      "routine.id": routineId,
      "http.failure.kind": httpFailureKind(error),
    });
    if (isEgressRefused(error)) throw new RoutineWatchError("Could not check the product page.");
    throw new RoutineWatchRetry("Could not check the product page.");
  }
  return readRestockPage(
    decodeWebText(response.body, response.contentType),
    response.contentType,
    watch.variant,
    [watch.url!, response.url],
  );
}

/** Checks in a row that may fail to read a page's stock, before any ever did, until it pauses. */
const MAX_UNREADABLE_CHECKS = 3;

/**
 * Pure: a restock watch runs its routine only when the item, last seen out of stock, is available
 * again. A check that cannot tell keeps the last definite answer, so unavailable, then unknown,
 * then available still counts, and available, then unknown, then available does not. A page
 * whose stock no check has ever read pauses the watch after a few tries, since it may never tell.
 */
export function compareRestockObservation(
  previous: RoutineWatchState | null,
  observation: RestockObservation,
  now: Date,
): { changed: boolean; state: RoutineWatchState } {
  const lastKnownAvailability =
    observation.availability !== "unknown"
      ? observation.availability
      : previous?.restock?.lastKnownAvailability;
  // A pause starts the count over, so a resumed watch gets its tries again.
  const paused = previous?.outcome === "failed" && !previous.retrying;
  const unknownChecks = lastKnownAvailability
    ? undefined
    : (paused ? 0 : (previous?.restock?.unknownChecks ?? 0)) + 1;
  if (unknownChecks !== undefined && unknownChecks >= MAX_UNREADABLE_CHECKS)
    throw new RoutineWatchError("Could not read product availability from this page.");
  const restock: RestockObservation = {
    ...observation,
    ...(lastKnownAvailability ? { lastKnownAvailability } : {}),
    ...(unknownChecks !== undefined ? { unknownChecks } : {}),
  };
  const base = {
    checkedAt: now.toISOString(),
    fingerprint: sha256(stableStringify(restock)),
    restock,
  };
  if (!previous?.restock)
    return { changed: false, state: { ...base, outcome: "baseline", detail: null } };
  const changed =
    observation.availability === "available" &&
    previous.restock.lastKnownAvailability === "unavailable";
  if (!changed) return { changed, state: { ...base, outcome: "unchanged", detail: null } };
  return { changed, state: { ...base, outcome: "changed", detail: restockDetail(restock) } };
}

function restockDetail(restock: RestockObservation): string {
  const item = restock.productName ? `"${restock.productName}"` : "The watched item";
  const lines = [
    `${item}${restock.variant ? ` (${restock.variant})` : ""} is back in stock. It was out of stock at an earlier check.`,
  ];
  if (restock.price) lines.push(`Price: ${restock.price}`);
  if (restock.seller) lines.push(`Seller: ${restock.seller}`);
  return lines.join("\n");
}

/**
 * A watch's last check as a model may read it: a restock check keeps only its fixed fields, since
 * the product's name, variant, price and seller, and a change note naming them, are page text.
 */
export function modelSafeWatchState(state: RoutineWatchState | null): RoutineWatchState | null {
  if (!state?.restock) return state;
  const { availability, lastKnownAvailability } = state.restock;
  return {
    checkedAt: state.checkedAt,
    outcome: state.outcome,
    ...(state.retrying ? { retrying: state.retrying } : {}),
    fingerprint: state.fingerprint,
    restock: { availability, ...(lastKnownAvailability ? { lastKnownAvailability } : {}) },
    detail: state.outcome === "failed" ? state.detail : null,
  };
}
