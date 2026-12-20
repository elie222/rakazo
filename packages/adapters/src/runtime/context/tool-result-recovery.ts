import { randomBytes } from "node:crypto";
import { sliceWellFormed, textBoundary } from "@rakazo/core";
import { redactKeptToolText } from "../../integrations/connector-safety.js";
import {
  TOOL_RESULT_BAD_OFFSET,
  TOOL_RESULT_UNAVAILABLE,
  toolResultRecoveryNotice,
} from "./tool-result-recovery.prompt.js";

const RESULT_MAX_BYTES = 1_000_000;
const ATTEMPT_MAX_BYTES = 4_000_000;
const PAGE_MAX_BYTES = 4_096;

// A JSON escape is one unit of the retained text, even when a page
// only contains a fragment of the JSON. Keep escaped surrogate pairs together.
function pageBoundary(text: string, limit: number): number {
  const end = textBoundary(text, limit);
  if (end === 0 || end === text.length) return end;
  // A pair of Unicode escapes spans at most 12 code units. If the window
  // starts inside a run of backslashes, skip the one escaped from outside.
  const start = Math.max(0, end - 11);
  let run = start;
  while (run > 0 && text[run - 1] === "\\") run--;
  const from = start + ((start - run) % 2);
  const escapes =
    /\\(?:u[dD][89a-bA-B][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[\s\S])/g;
  for (const match of text.slice(from, end + 11).matchAll(escapes)) {
    const index = from + match.index;
    if (index >= end) break;
    if (index + match[0].length > end) return index;
  }
  return end;
}

function encodePage(text: string, offset: number, size: number, hasMore = false): string {
  const encode = (length: number) => {
    const part = sliceWellFormed(text, length);
    return JSON.stringify({
      untrusted: true,
      text: part,
      offset,
      ...(hasMore || part.length < text.length ? { nextOffset: offset + part.length } : {}),
    });
  };
  let low = 0;
  let high = Math.min(size, text.length);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(encode(middle), "utf8") <= size) low = middle;
    else high = middle - 1;
  }
  return encode(pageBoundary(text, low));
}

/** Keep the cursor aligned with the text the model actually receives under context pressure. */
export function shortenToolResultPage(source: string, size: number): string | undefined {
  try {
    const page = JSON.parse(source);
    if (
      page?.untrusted === true &&
      typeof page.text === "string" &&
      Number.isSafeInteger(page.offset)
    )
      return encodePage(page.text, page.offset, size, page.nextOffset !== undefined);
  } catch {
    return undefined;
  }
}

/** One store per runtime invocation, shared by neither other agents nor resumed attempts. */
export class ToolResultRecovery {
  private readonly results = new Map<string, { callId: string; text: string }>();
  private readonly ids = new Map<string, string>();
  private readonly candidates = new Set<string>();
  private bytes = 0;

  constructor(private readonly secrets: readonly string[] = []) {}

  offer(callId: string, text: string): void {
    if (callId && text.length > 128 && text.length <= RESULT_MAX_BYTES) this.candidates.add(callId);
  }

  private retain(callId: string, text: string): void {
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > RESULT_MAX_BYTES || this.bytes + bytes > ATTEMPT_MAX_BYTES) return;
    const safe = redactKeptToolText(
      text,
      this.secrets.flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1)]),
    );
    const safeBytes = Buffer.byteLength(safe, "utf8");
    if (safeBytes > RESULT_MAX_BYTES || this.bytes + safeBytes > ATTEMPT_MAX_BYTES) return;
    const id = randomBytes(9).toString("base64url");
    this.results.set(id, { callId, text: safe });
    this.ids.set(callId, id);
    this.bytes += Math.max(bytes, safeBytes);
  }

  notice = (callId: string, shortenedFrom?: string): string | undefined => {
    if (shortenedFrom !== undefined && this.candidates.delete(callId))
      this.retain(callId, shortenedFrom);
    const id = this.ids.get(callId);
    return id === undefined ? undefined : toolResultRecoveryNotice(id);
  };

  sourceCallId(id: unknown) {
    return typeof id === "string" ? this.results.get(id)?.callId : undefined;
  }

  read({ id, offset = 0 }: Record<string, unknown>): string {
    const text = typeof id === "string" ? this.results.get(id)?.text : undefined;
    if (text === undefined) return JSON.stringify({ error: TOOL_RESULT_UNAVAILABLE });
    if (
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= text.length ||
      pageBoundary(text, offset) !== offset
    )
      return JSON.stringify({ error: TOOL_RESULT_BAD_OFFSET });
    return encodePage(text.slice(offset), offset, PAGE_MAX_BYTES);
  }
}
