import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AdapterContext, ConnectorTool } from "@rakazo/adapter-kit";
import { redactSecrets } from "@rakazo/core";
import {
  redactConnectorPayload,
  sanitizeConnectorError,
} from "../integrations/connector-safety.js";
import { SAVE_TO_ARGUMENT, SAVE_TO_FIELD } from "./mcp-connector.tool-definition.js";
import { MAX_MCP_RESPONSE_BYTES } from "./mcp-response-limit.js";
import {
  SAVE_TO_INVALID,
  SAVE_TO_NOTHING,
  SAVE_TO_SECRET_PATH,
  SAVE_TO_UNAVAILABLE,
  saveToTooLarge,
} from "./mcp-saved-result.prompt.js";

/** A larger response already fails at the transport, so nothing bigger can be saved. */
export const MAX_MCP_SAVED_RESULT_BYTES = MAX_MCP_RESPONSE_BYTES;

const PREVIEW_BYTES = 2048;

type SaveTo = { path: string; overwrite: boolean };

/**
 * Adds the reserved `saveTo` argument to a tool, unless its schema names a `saveTo` of its own
 * anywhere, nested or composed schemas included.
 */
export function withSaveToArgument(tool: ConnectorTool): ConnectorTool {
  const { properties } = tool.inputSchema;
  const own = properties && typeof properties === "object" ? properties : {};
  if (JSON.stringify(tool.inputSchema).includes(`"${SAVE_TO_ARGUMENT}"`) || !tool.route)
    return tool;
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: { ...own, [SAVE_TO_ARGUMENT]: SAVE_TO_FIELD },
    },
    route: { ...tool.route, savesResult: true },
  };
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
  if (result.structuredContent !== undefined)
    return {
      text: JSON.stringify(result.structuredContent),
      format: "json" as const,
      skipped: parts.length - texts.length,
    };
  const text = texts.join("\n");
  let format: "json" | "text" = "text";
  try {
    JSON.parse(text);
    format = "json";
  } catch {}
  return { text, format, skipped: parts.length - texts.length };
}

/**
 * Writes a tool's whole result, redacted as the model would see it, to the bot's computer and
 * returns a receipt for the model in its place.
 */
export async function saveMcpResult(
  result: CallToolResult,
  saveTo: SaveTo,
  secrets: string[],
  context: AdapterContext,
): Promise<{ data: unknown } | { error: string }> {
  if (!context.writeComputerFile) return { error: SAVE_TO_UNAVAILABLE };
  // The path is echoed in the receipt and the run's activity.
  if (redactSecrets(saveTo.path, secrets) !== saveTo.path) return { error: SAVE_TO_SECRET_PATH };
  const { text, format, skipped } = savedContent(
    redactConnectorPayload(result, secrets) as CallToolResult,
  );
  if (!text) return { error: SAVE_TO_NOTHING };
  const size = Buffer.byteLength(text, "utf8");
  if (size > MAX_MCP_SAVED_RESULT_BYTES)
    return { error: saveToTooLarge(size, MAX_MCP_SAVED_RESULT_BYTES) };
  let saved: Awaited<ReturnType<NonNullable<AdapterContext["writeComputerFile"]>>>;
  try {
    saved = await context.writeComputerFile(saveTo.path, text, { overwrite: saveTo.overwrite });
  } catch (error) {
    return { error: sanitizeConnectorError(error, secrets) };
  }
  return {
    data: {
      saved: {
        path: saved.path,
        bytes: saved.bytes,
        sha256: saved.sha256,
        format,
        ...(skipped ? { skippedBinaryParts: skipped } : {}),
      },
      // From the file as written, so a run secret cut at the boundary is already gone.
      preview: new TextDecoder().decode(
        new TextEncoder().encode(saved.text).subarray(0, PREVIEW_BYTES),
      ),
    },
  };
}
