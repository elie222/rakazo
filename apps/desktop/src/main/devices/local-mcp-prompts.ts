import { stat } from "node:fs/promises";
import type { LocalMcpPrompts } from "@rakazo/adapters/local-mcp-host";
import type { BrowserWindow } from "electron";
import { app, dialog } from "electron";
import { desktop } from "../desktop-state.js";
import { t } from "../i18n.js";

/** The trust boundary for local tool servers: only clicks here pick a config or approve a launch. */
export function localMcpPrompts(host: string): LocalMcpPrompts {
  // Every prompt of one import stays on the window it began on.
  let win: BrowserWindow | null = null;
  return {
    async chooseConfig(signal) {
      win = desktop.mainWindow;
      if (!win || win.isDestroyed()) return null;
      // A bot asks while the person may be elsewhere, so bring the prompt to them.
      if (!win.isVisible()) win.show();
      else if (!win.isFocused()) app.dock?.bounce("informational");
      const { response } = await dialog.showMessageBox(win, {
        type: "question",
        message: t("Connect an MCP server from this computer?"),
        detail: t(
          "A bot on {host} asked. Choose the config that lists the server. You approve each command before it runs.",
          { host },
        ),
        buttons: [t("Cancel"), t("Choose…")],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal,
      });
      if (response !== 1 || signal.aborted || win.isDestroyed()) return null;
      const { canceled, filePaths } = await dialog.showOpenDialog(win, {
        // Only macOS offers files and folders in one picker.
        properties: [
          "openFile",
          "showHiddenFiles",
          ...(process.platform === "darwin" ? (["openDirectory"] as const) : []),
        ],
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      const [path] = filePaths;
      if (canceled || !path) return null;
      return { path, folder: (await stat(path)).isDirectory() };
    },
    async approve({ name, config, launch, more }, signal) {
      if (!win || win.isDestroyed() || signal.aborted) return "stop";
      const { response } = await dialog.showMessageBox(win, {
        type: "warning",
        message: t("Let bots run {name} on this computer?", { name }),
        detail: [
          t("Bots on {host} will use it with your account’s permissions.", { host }),
          "",
          ...launch,
          "",
          config,
        ].join("\n"),
        buttons: [t("Cancel"), t("Allow"), ...(more ? [t("Skip")] : [])],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal,
      });
      if (response === 1) return "allow";
      return response === 2 ? "skip" : "stop";
    },
  };
}

/** Settings lists the approved servers and may be open while a bot connects one. */
export function sendLocalMcpChange() {
  const win = desktop.mainWindow;
  if (win && !win.isDestroyed()) win.webContents.send("desktop.device.localMcpChanged");
}
