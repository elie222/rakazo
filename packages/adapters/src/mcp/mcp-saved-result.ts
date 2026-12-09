import { isDeepStrictEqual } from "node:util";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AdapterContext, ConnectorTool } from "@rakazo/adapter-kit";
import { redactSecrets } from "@rakazo/core";
import { collectLogIds } from "../integrations/connector-log-ids.js";
import {
  redactConnectorPayload,
  redactJsonText,
  sanitizeConnectorError,
} from "../integrations/connector-safety.js";
import { SELECTED_SCHEMA_MAX_BYTES } from "../tools/lazy-tool-catalog.js";
import { SAVE_TO_ARGUMENT, SAVE_TO_FIELD } from "./mcp-connector.tool-definition.js";
import { MAX_MCP_RESPONSE_BYTES } from "./mcp-response-limit.js";
import {
  SAVE_TO_INVALID,
  SAVE_TO_NOTHING,
  SAVE_TO_SECRET_PATH,
  saveToTooLarge,
} from "./mcp-saved-result.prompt.js";

/** A larger response already fails at the transport, so nothing bigger can be saved. */
export const MAX_MCP_SAVED_RESULT_BYTES = MAX_MCP_RESPONSE_BYTES;

const PREVIEW_BYTES = 2048;
const MAX_LOG_IDS = 20;
const MAX_LOG_ID_LENGTH = 200;

type SaveTo = { path: string; overwrite: boolean };

/** Whether a schema declares a `saveTo` property anywhere, nested or composed schemas included. */
function declaresSaveTo(schema: unknown): boolean {
  if (!schema || typeof schema !== "object") return false;
  if (Array.isArray(schema)) return schema.some(declaresSaveTo);
  const { properties } = schema as Record<string, unknown>;
  if (properties && typeof properties === "object" && Object.hasOwn(properties, SAVE_TO_ARGUMENT))
    return true;
  return Object.values(schema).some(declaresSaveTo);
}

/**
 * Adds the reserved `saveTo` argument to a tool, unless the tool declares its own `saveTo` or the
 * longer schema would no longer fit the tool catalog.
 */
export function withSaveToArgument(tool: ConnectorTool): ConnectorTool {
  if (!tool.route || declaresSaveTo(tool.inputSchema)) return tool;
  const { properties } = tool.inputSchema;
  const own = properties && typeof properties === "object" ? properties : {};
  const inputSchema = {
    ...tool.inputSchema,
    properties: { ...own, [SAVE_TO_ARGUMENT]: SAVE_TO_FIELD },
  };
  if (Buffer.byteLength(JSON.stringify(inputSchema), "utf8") > SELECTED_SCHEMA_MAX_BYTES)
    return tool;
  return { ...tool, inputSchema, route: { ...tool.route, savesResult: true } };
}

/** Splits `saveTo` from the arguments sent to the server. */
export function takeSaveTo(
  args: Record<string, unknown>,
): { args: Record<string, unknown>; saveTo?: SaveTo } | { error: string } {
  if (!Object.hasOwn(args, SAVE_TO_ARGUMENT)) return { args };
  const { [SAVE_TO_ARGUMENT]: raw, ...rest } = args;
  if (raw === undefined || raw === null) return { args: rest };
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
  const path = typeof raw === "string" ? raw : record?.path;
  if (typeof path !== "string" || !path.trim()) return { error: SAVE_TO_INVALID };
  return { args: rest, saveTo: { path, overwrite: record?.overwrite === true } };
}

/** Structured content as JSON, else the text parts; images and other binary parts are skipped. */
function savedContent(result: CallToolResult) {
  const parts = Array.isArray(result.content) ? result.content : [];
  const texts = parts.flatMap((part) => (part.type === "text" ? [part.text] : []));
  const skipped = parts.length - texts.length;
  const text = texts.join("\n");
  let parsed: unknown;
  try {
    parsed = texts.length > 0 ? JSON.parse(text) : undefined;
  } catch {}
  // JSON text holding the same data is the server's exact output, so it is kept over structured
  // content, in which large integers lose precision.
  if (
    result.structuredContent !== undefined &&
    (parsed === undefined || !isDeepStrictEqual(parsed, result.structuredContent))
  )
    return { text: JSON.stringify(result.structuredContent), format: "json" as const, skipped };
  return { text, format: parsed === undefined ? ("text" as const) : ("json" as const), skipped };
}

export type SavedResultWrite = Awaited<
  ReturnType<NonNullable<AdapterContext["writeComputerFile"]>>
>;

/**
 * Writes a tool's whole result, redacted as the model would see it, to the bot's computer and
 * returns a receipt for the model in its place.
 */
export async function saveMcpResult(
  result: CallToolResult,
  saveTo: SaveTo,
  secrets: string[],
  write: SavedResultWrite,
): Promise<{ data: unknown } | { error: string }> {
  // The path is echoed in the receipt and the run's activity.
  if (redactSecrets(saveTo.path, secrets) !== saveTo.path) return { error: SAVE_TO_SECRET_PATH };
  const redacted = redactConnectorPayload(result, secrets) as CallToolResult;
  // JSON in a text part is one string to the payload redaction, so each part's decoded values are
  // checked before parts are joined.
  if (Array.isArray(redacted.content)) {
    redacted.content = redacted.content.map((part) =>
      part.type === "text" ? { ...part, text: redactJsonText(part.text, secrets) } : part,
    );
  }
  const { text, format, skipped } = savedContent(redacted);
  if (!text) return { error: SAVE_TO_NOTHING };
  const size = Buffer.byteLength(text, "utf8");
  if (size > MAX_MCP_SAVED_RESULT_BYTES)
    return { error: saveToTooLarge(size, MAX_MCP_SAVED_RESULT_BYTES) };
  let saved: Awaited<ReturnType<SavedResultWrite>>;
  try {
    saved = await write(text);
  } catch (error) {
    return { error: sanitizeConnectorError(error, secrets) };
  }
  // The run records the result's log ids as effects, so the receipt keeps a bounded few.
  const logIds = collectLogIds(redacted)
    .filter((logId) => logId.length <= MAX_LOG_ID_LENGTH)
    .slice(0, MAX_LOG_IDS);
  return {
    data: {
      saved: {
        path: saved.path,
        bytes: saved.bytes,
        sha256: saved.sha256,
        format,
        ...(skipped ? { skippedBinaryParts: skipped } : {}),
      },
      ...(logIds.length ? { logs: logIds.map((logId) => ({ logId })) } : {}),
      // From the file as written, so a run secret cut at the boundary is already gone.
      preview: new TextDecoder().decode(
        new TextEncoder().encode(saved.text).subarray(0, PREVIEW_BYTES),
      ),
    },
  };
}
