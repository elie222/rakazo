import type { RestockObservation, RoutineWatchState } from "@rakazo/contracts";
import type { SafeWebFetchOptions } from "../web/web-ssrf.js";
import { decodeWebText } from "../web/web-ssrf.js";
import { fetchWatchedPage } from "./routine-page-fetch.js";
import { readRestockPage } from "./routine-restock-page.js";
import { restockDetail } from "./routine-watch.prompt.js";
import { RoutineWatchError } from "./routine-watch-errors.js";
import { sha256, stableStringify } from "./routine-watch-reading.js";

/** Reads what a public product page says about its stock. */
export async function checkRestockPage(
  http: Pick<SafeWebFetchOptions, "fetch" | "resolveHostname"> | undefined,
  watch: { url?: string; variant?: string },
  routineId: string,
): Promise<RestockObservation> {
  const response = await fetchWatchedPage(http, watch.url!, routineId, {
    name: "product page",
    failureEvent: "routine.restock_check_failed",
    accept: "text/html,application/xhtml+xml,application/json;q=0.9",
    truncate: true,
  });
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

/**
 * A watch's last check as a model may read it: a restock check keeps only its fixed fields, since
 * the product's name, variant, price and seller, and a change note naming them, are page text. A
 * web page check loses its text and its change note for the same reason.
 */
export function modelSafeWatchState(state: RoutineWatchState | null): RoutineWatchState | null {
  if (state?.pageText !== undefined) {
    const { pageText: _pageText, ...rest } = state;
    return { ...rest, detail: state.outcome === "changed" ? null : state.detail };
  }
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
