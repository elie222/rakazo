import { session } from "electron";
import { permissionTarget } from "../desktop-state.js";
import { handleIpc } from "../ipc/ipc.js";
import { isMcpOAuthServerId, mcpOAuthPartition } from "../windows/window-open.js";
import { mcpOAuthExpectations, parseMcpOAuthExpectation } from "./oauth-callback.js";

/** Registers the per-server MCP sign-in browser IPC handlers for the app window. */
export function registerMcpBrowserIpc() {
  // Signing an MCP server in again with another account starts from an empty
  // browser: no cookies, no cached login pages, no stored site data.
  handleIpc("desktop.mcpBrowser.clear", async (_event, serverId) => {
    const target = permissionTarget();
    if (!target || !isMcpOAuthServerId(serverId))
      throw new Error("Invalid sign-in browser request.");
    const browser = session.fromPartition(mcpOAuthPartition(target.url, serverId));
    await Promise.all([
      browser.clearStorageData(),
      browser.clearCache(),
      browser.clearAuthCache(),
      browser.clearCodeCaches({}),
    ]);
  });
  handleIpc("desktop.mcpBrowser.expectOAuth", (event, raw) => {
    const expectation = parseMcpOAuthExpectation(raw);
    if (!expectation) throw new Error("Invalid sign-in expectation.");
    mcpOAuthExpectations.set(event.sender, expectation);
  });
  handleIpc("desktop.mcpBrowser.cancelOAuth", (event, serverId, state) => {
    if (!isMcpOAuthServerId(serverId)) return;
    if (typeof state !== "string" || state.length === 0) return;
    mcpOAuthExpectations.clear(event.sender, serverId, state);
  });
}
