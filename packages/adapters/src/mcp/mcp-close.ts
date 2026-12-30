import { settleWithTimeout } from "@rakazo/core";

/** Leave room to reconnect, while allowing the SDK's four-second stdio shutdown. */
export const MCP_CLOSE_TIMEOUT_MS = 5_000;

/** Best-effort cleanup: observe late failures without waiting forever for a transport. */
export async function closeMcpResource(close: () => Promise<void>): Promise<void> {
  await settleWithTimeout(Promise.resolve().then(close), MCP_CLOSE_TIMEOUT_MS);
}
