import { mapMcpResultImageData, toolResultImage } from "./mcp-result-images.js";
import { MCP_IMAGE_NOT_ATTACHED } from "./mcp-result-images.prompt.js";

const MAX_RESULT_BYTES = 1_000_000;

export function limitRemoteMcpPayload(value: unknown): unknown {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) return value;
  if (Buffer.byteLength(serialized, "utf8") <= MAX_RESULT_BYTES) return value;
  const budgeted = mapMcpResultImageData(value, (data) => (toolResultImage(data) ? "" : data));
  if (budgeted !== value && Buffer.byteLength(JSON.stringify(budgeted), "utf8") <= MAX_RESULT_BYTES)
    return value;

  // The truncated envelope cannot carry image parts. Keep base64 out of its text preview.
  const preview = mapMcpResultImageData(budgeted, (data) => data && MCP_IMAGE_NOT_ATTACHED);
  const bytes = Buffer.allocUnsafe(MAX_RESULT_BYTES);
  const written = bytes.write(preview === value ? serialized : JSON.stringify(preview), "utf8");
  return {
    truncated: true,
    content: bytes.toString("utf8", 0, written),
  };
}
