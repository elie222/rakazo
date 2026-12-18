import * as z from "zod";
import { Id, IsoDate } from "../ids.js";
import { PageVersionNumber } from "./page-collaboration.js";

/** A page declares at most this many live sources. */
export const PAGE_LIVE_SOURCES_MAX = 8;
export const PAGE_SOURCE_ID_MAX_LENGTH = 64;
/** Automatic refresh is kept within these bounds, in seconds. */
const PAGE_LIVE_REFRESH_MIN_SECONDS = 15;
const PAGE_LIVE_REFRESH_MAX_SECONDS = 86_400;
export const PAGE_LIVE_ARGS_MAX_BYTES = 8_192;
/** The most of one live reading a viewer receives, as JSON. */
export const PAGE_LIVE_RESULT_MAX_BYTES = 256 * 1024;

/** The refresh interval a source runs at: its declared seconds, kept within the bounds. */
export function pageLiveRefreshSeconds(seconds: number | undefined): number | undefined {
  if (seconds === undefined || !Number.isFinite(seconds)) return undefined;
  return Math.min(
    PAGE_LIVE_REFRESH_MAX_SECONDS,
    Math.max(PAGE_LIVE_REFRESH_MIN_SECONDS, Math.round(seconds)),
  );
}

/**
 * What a page's `live` declaration may hold. The tool and its arguments are fixed when the page
 * is saved; a viewer's request names only the source, never these.
 */
export const PageLiveBindingSchema = z.strictObject({
  tool: z.string().trim().min(1).max(200),
  args: z.record(z.string(), z.json()).optional(),
  refreshSeconds: z.number().int().positive().optional(),
});
export type PageLiveBinding = z.infer<typeof PageLiveBindingSchema>;

const PageSourceIdSchema = z.string().min(1).max(PAGE_SOURCE_ID_MAX_LENGTH);

export const PageSourceReadInputSchema = z.strictObject({
  pageId: Id,
  /** The version being viewed; the latest the viewer may read when absent. */
  version: PageVersionNumber.optional(),
  sourceId: PageSourceIdSchema,
});
export type PageSourceReadInput = z.infer<typeof PageSourceReadInputSchema>;

/** An installed app names only the source and version it shows; its page is its token's. */
export const PageAppSourceBodySchema = PageSourceReadInputSchema.omit({ pageId: true });

/**
 * One signal of a viewer's open live source: read it again. It carries no value and nothing about
 * the viewer; `everySeconds` is the clamped interval the page declared, which the host uses to
 * slow down after errors. A heartbeat only keeps the stream alive.
 */
export const PageSourceTickSchema = z.strictObject({
  type: z.enum(["tick", "heartbeat"]),
  everySeconds: z.number().int().optional(),
});
export type PageSourceTick = z.infer<typeof PageSourceTickSchema>;

export const PageSourceReadSchema = z.strictObject({
  value: z.json(),
  asOf: IsoDate,
});
export type PageSourceRead = z.infer<typeof PageSourceReadSchema>;

/** Why a viewer's live read has no value. Codes only: no account or app detail travels with them. */
export const PAGE_SOURCE_ERRORS = [
  "not_connected",
  "forbidden",
  "too_large",
  "rate_limited",
  "failed",
] as const;
export type PageSourceError = (typeof PAGE_SOURCE_ERRORS)[number];

export const PAGE_SOURCE_ERROR_CODES: Readonly<Record<PageSourceError, string>> = {
  not_connected: "PAGE_SOURCE_NOT_CONNECTED",
  forbidden: "PAGE_SOURCE_FORBIDDEN",
  too_large: "PAGE_SOURCE_TOO_LARGE",
  rate_limited: "PAGE_SOURCE_RATE_LIMITED",
  failed: "PAGE_SOURCE_FAILED",
};

export function pageSourceErrorOf(code: unknown): PageSourceError {
  return PAGE_SOURCE_ERRORS.find((error) => PAGE_SOURCE_ERROR_CODES[error] === code) ?? "failed";
}
