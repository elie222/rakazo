import type { Message } from "@earendil-works/pi-ai";
import { modelImageLimitError } from "@rakazo/core";
import {
  SCREENSHOT_REMOVED_NOTE,
  STALE_PAGE_STATE_NOTE,
  TOOL_IMAGE_REMOVED_NOTE,
} from "./runtime-context.prompt.js";

type ToolResultMessage = Extract<Message, { role: "toolResult" }>;

const DEFAULT_COMPUTER_SCREENSHOTS_TO_KEEP = 2;

export class ModelImageLimitError extends Error {}

/**
 * Tools whose result is a view of the current page or screen. Each new result supersedes the
 * earlier ones, so older results only cost context: a long browsing run otherwise re-sends every
 * snapshot it ever took on every model call.
 */
const PAGE_STATE_TOOL_NAMES = new Set([
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  "computer_observe",
  "computer_act",
]);
const DEFAULT_PAGE_STATE_RESULTS_TO_KEEP = 3;
/**
 * Only results that actually carry a page (a snapshot tree, an observation) are worth trimming
 * or counting. Navigation confirmations, action receipts and errors are a line or two: trimming
 * them saves nothing, and counting them would push real page state out of the kept set.
 */
const STALE_PAGE_STATE_MIN_CHARS = 1_000;

/**
 * Replace all but the most recent large page-state tool results with a short note. The runtime
 * context policy applies this only when it rebuilds a run's transcript, never to a transcript the
 * model has already seen.
 */
export function pruneStalePageStateContext(
  messages: Message[],
  keep = DEFAULT_PAGE_STATE_RESULTS_TO_KEEP,
): Message[] {
  let remaining = Math.max(0, Math.floor(keep));
  let transformed: Message[] | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "toolResult" || !PAGE_STATE_TOOL_NAMES.has(message.toolName)) continue;
    // Failures are diagnostics, not fresh page state, even when their text is large.
    const returnedError = (message.details as { error?: unknown } | undefined)?.error;
    if (message.isError || (returnedError !== undefined && returnedError !== null)) continue;
    if (textLength(message) < STALE_PAGE_STATE_MIN_CHARS) continue;
    if (remaining > 0) {
      remaining -= 1;
      continue;
    }
    transformed ??= [...messages];
    transformed[index] = {
      ...message,
      content: [{ type: "text", text: STALE_PAGE_STATE_NOTE }],
    };
  }
  return transformed ?? messages;
}

function textLength(message: ToolResultMessage): number {
  let total = 0;
  for (const part of message.content) {
    if (part.type === "text") total += part.text.length;
  }
  return total;
}

/**
 * Keep transient screenshots bounded, while retaining independent visual
 * evidence until the model's image or context budget requires its removal.
 */
export function pruneComputerScreenshotContext(
  messages: Message[],
  maxImagesPerPrompt?: number,
): Message[] {
  const imageLimit = normalizedImageLimit(maxImagesPerPrompt);
  const userImages = userImageCount(messages);
  if (imageLimit !== undefined && userImages > imageLimit) {
    throw new ModelImageLimitError(modelImageLimitError(imageLimit));
  }

  let remaining = imageLimit === undefined
    ? Number.POSITIVE_INFINITY
    : imageLimit - userImages;
  let screenshotsRemaining = DEFAULT_COMPUTER_SCREENSHOTS_TO_KEEP;
  const unread = new Set(unreadToolResults(messages));

  // Unread independent evidence must fit whole. Do not silently remove
  // images before the model has had an opportunity to examine them.
  const unreadEvidenceImages = [...unread].reduce(
    (count, message) =>
      count + (isComputerScreenshot(message) ? 0 : imagePartCount(message)),
    0,
  );
  if (unreadEvidenceImages > remaining && imageLimit !== undefined) {
    throw new ModelImageLimitError(modelImageLimitError(imageLimit));
  }
  remaining -= unreadEvidenceImages;

  let transformed: Message[] | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!isToolImageMessage(message)) continue;

    const screenshot = isComputerScreenshot(message);
    if (!screenshot && unread.has(message)) continue;

    const images = imagePartCount(message);
    const keep = Math.min(
      images,
      remaining,
      screenshot ? screenshotsRemaining : Number.POSITIVE_INFINITY,
    );
    remaining -= keep;
    if (screenshot) screenshotsRemaining -= keep;
    if (keep === images) continue;

    const keepFromImage = images - keep;
    let imagesSeen = 0;
    transformed ??= [...messages];
    transformed[index] = {
      ...message,
      content: [
        ...message.content.filter((part) => {
          if (part.type !== "image") return true;
          imagesSeen += 1;
          return imagesSeen > keepFromImage;
        }),
        {
          type: "text",
          text: screenshot ? SCREENSHOT_REMOVED_NOTE : TOOL_IMAGE_REMOVED_NOTE,
        },
      ],
    };
  }
  return transformed ?? messages;
}

/** Remove stale page state and screenshots, respecting the model image limit. */
export function pruneForRebuild(messages: Message[], maxImagesPerPrompt?: number): Message[] {
  return pruneComputerScreenshotContext(pruneStalePageStateContext(messages), maxImagesPerPrompt);
}

/** A model's image limit as a whole number, or undefined when it has none or it isn't finite. */
export function normalizedImageLimit(maxImagesPerPrompt?: number): number | undefined {
  if (maxImagesPerPrompt === undefined || !Number.isFinite(maxImagesPerPrompt)) return undefined;
  return Math.max(0, Math.floor(maxImagesPerPrompt));
}

export function imagePartCount(message: Message): number {
  if (!Array.isArray(message.content)) return 0;
  return (message.content as Array<{ type: string }>).filter((part) => part.type === "image")
    .length;
}

export function unreadToolResults(messages: Message[]): ToolResultMessage[] {
  const latestReply = messages.findLastIndex((message) => message.role === "assistant");
  return messages.slice(latestReply + 1).filter((message) => message.role === "toolResult");
}

function userImageCount(messages: Message[]): number {
  return messages.reduce(
    (count, message) => (message.role === "toolResult" ? count : count + imagePartCount(message)),
    0,
  );
}

/** Count the images required to preserve unread independent evidence. */
export function requiredRebuildImageCount(messages: Message[]): number {
  const unread = unreadToolResults(pruneStalePageStateContext(messages));
  let screenshots = 0;
  let evidence = 0;
  for (const message of unread) {
    if (isComputerScreenshot(message)) screenshots += imagePartCount(message);
    else evidence += imagePartCount(message);
  }
  return (
    userImageCount(messages) +
    evidence +
    Math.min(screenshots, DEFAULT_COMPUTER_SCREENSHOTS_TO_KEEP)
  );
}

function isToolImageMessage(message: Message | undefined): message is ToolResultMessage {
  return message?.role === "toolResult" && message.content.some((part) => part.type === "image");
}

function isComputerScreenshot(message: ToolResultMessage): boolean {
  const details = message.details;
  return Boolean(
    details &&
      typeof details === "object" &&
      "frameId" in details &&
      typeof (details as { frameId?: unknown }).frameId === "string",
  );
}
