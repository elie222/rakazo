import { spawn } from "node:child_process";
import path from "node:path";
import type { MessageBoxOptions } from "electron";
import { app, BrowserWindow, dialog } from "electron";
import { t } from "../i18n.js";
import { handleIpc, sentFrom } from "../ipc/ipc.js";
import { reportDesktopError } from "../system/monitoring.js";
import { macAppHandlers } from "./mac-app-handlers.js";
import { createMacApps } from "./mac-apps.js";
import { MAC_HELPER_TIMEOUT_MS, runMacHelper } from "./mac-helper.js";

/** macOS only: installed builds ship the helper as an extra resource; `pnpm build` compiles it. */
export function registerMacApps() {
  const helper = app.isPackaged
    ? path.join(process.resourcesPath, "mac-apps", "rakazo-mac-apps")
    : path.join(app.getAppPath(), "build", "mac-apps", "rakazo-mac-apps");
  const report = (error: unknown) =>
    reportDesktopError(error, "desktop.ipc", { "ipc.channel": "macApps" });
  const macApps = createMacApps({
    handlers: macAppHandlers,
    helper: (kind, command, input) =>
      runMacHelper(
        (args) => spawn(helper, args, { stdio: "pipe", timeout: MAC_HELPER_TIMEOUT_MS }),
        kind,
        command,
        input,
        report,
      ),
    confirm: async (sender, { title, detail, action }, signal) => {
      const options: MessageBoxOptions = {
        type: "question",
        message: title,
        detail,
        buttons: [action, t("Cancel")],
        // A bot opens this while the person may be typing, so Return must not approve it.
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        signal,
      };
      const win = BrowserWindow.fromWebContents(sender);
      if (!win || win.isDestroyed() || !win.isFocused()) return undefined;
      const { response } = await dialog.showMessageBox(win, options);
      return response === 0;
    },
    stillFromApp: (event) => sentFrom("app", event),
    report,
  });
  handleIpc("desktop.macApps.prepare", (event, request) => macApps.prepare(event, request));
  handleIpc("desktop.macApps.perform", (event, ticket) => macApps.perform(event, ticket));
}
