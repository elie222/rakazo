import { createHash, randomBytes } from "node:crypto";
import type { ConnectorTool } from "@rakazo/adapter-kit";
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
  return encode(low);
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

/** Bind evidence to its originating tool and connection without saving route metadata. */
export function recoverySource(tool: ConnectorTool): string {
  return createHash("sha256")
    .update(JSON.stringify([
      tool.name,
      tool.route?.connectorId ?? null,
      tool.route?.connectionId ?? null,
      tool.route?.resourceId ?? null,
      tool.route?.toolName ?? null,
    ]))
    .digest("hex");
}

export interface ToolResultRecoverySnapshot {
  version: 1;
  entries: Array<{ id: string; text: string; source?: string }>;
}

/** One bounded recovery store per agent turn. */
export class ToolResultRecovery {
  private readonly results = new Map<string, string>();
  private readonly ids = new Map<string, string>();
  private readonly candidates = new Map<string, string | undefined>();
  private readonly sources = new Map<string, string>();
  private bytes = 0;

  constructor(
    private readonly secrets: readonly string[] = [],
    snapshot?: ToolResultRecoverySnapshot,
    allowedSources?: ReadonlySet<string>,
  ) {
    if (snapshot?.version !== 1 || !Array.isArray(snapshot.entries)) return;
    for (const entry of snapshot.entries) {
      if (
        !entry ||
        typeof entry.id !== "string" ||
        !/^[A-Za-z0-9_-]{12}$/.test(entry.id) ||
        typeof entry.text !== "string" ||
        (entry.source !== undefined &&
          (typeof entry.source !== "string" ||
            !/^[a-f0-9]{64}$/.test(entry.source))) ||
        (allowedSources !== undefined &&
          (!entry.source || !allowedSources.has(entry.source))) ||
        this.results.has(entry.id)
      ) continue;
      const safe = this.redact(entry.text);
      const bytes = Math.max(
        Buffer.byteLength(entry.text, "utf8"),
        Buffer.byteLength(safe, "utf8"),
      );
      if (
        bytes === 0 ||
        bytes > RESULT_MAX_BYTES ||
        this.bytes + bytes > ATTEMPT_MAX_BYTES
      ) continue;
      this.results.set(entry.id, safe);
      if (entry.source) this.sources.set(entry.id, entry.source);
      this.bytes += bytes;
    }
  }

  private redact(text: string): string {
    return redactKeptToolText(
      text,
      this.secrets.flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1)]),
    );
  }

  snapshot(): ToolResultRecoverySnapshot {
    return {
      version: 1,
      entries: [...this.results].map(([id, text]) => ({
        id,
        text: this.redact(text),
        ...(this.sources.has(id) ? { source: this.sources.get(id) } : {}),
      })),
    };
  }

  offer(callId: string, text: string, source?: string): void {
    if (callId && text.length > 128 && text.length <= RESULT_MAX_BYTES)
      this.candidates.set(callId, source);
  }

  private retain(callId: string, text: string, source?: string): void {
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > RESULT_MAX_BYTES || this.bytes + bytes > ATTEMPT_MAX_BYTES) return;
    const safe = this.redact(text);
    const safeBytes = Buffer.byteLength(safe, "utf8");
    if (safeBytes > RESULT_MAX_BYTES || this.bytes + safeBytes > ATTEMPT_MAX_BYTES) return;
    const id = randomBytes(9).toString("base64url");
    this.results.set(id, safe);
    if (source) this.sources.set(id, source);
    this.ids.set(callId, id);
    this.bytes += Math.max(bytes, safeBytes);
  }

  notice = (callId: string, shortenedFrom?: string): string | undefined => {
    if (shortenedFrom !== undefined && this.candidates.has(callId)) {
      const source = this.candidates.get(callId);
      this.candidates.delete(callId);
      this.retain(callId, shortenedFrom, source);
    }
    const id = this.ids.get(callId);
    return id === undefined ? undefined : toolResultRecoveryNotice(id);
  };

  read({ id, offset = 0 }: Record<string, unknown>): string {
    const text = typeof id === "string" ? this.results.get(id) : undefined;
    if (text === undefined) return JSON.stringify({ error: TOOL_RESULT_UNAVAILABLE });
    if (
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= text.length ||
      textBoundary(text, offset) !== offset
    )
      return JSON.stringify({ error: TOOL_RESULT_BAD_OFFSET });
    return encodePage(text.slice(offset), offset, PAGE_MAX_BYTES);
  }
}
