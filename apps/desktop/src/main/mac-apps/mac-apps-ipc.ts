import { spawn } from "node:child_process";
import path from "node:path";
import { app } from "electron";
import { desktop } from "../desktop-state.js";
import { handleIpc, sentFrom } from "../ipc/ipc.js";
import { serverHeadersFor } from "../setup/setup-config.js";
import { reportDesktopError } from "../system/monitoring.js";
import { macAppHandlers } from "./mac-app-handlers.js";
import { createMacApps } from "./mac-apps.js";
import { MAC_HELPER_TIMEOUT_MS, runMacHelper } from "./mac-helper.js";
import { verifyMacClaim } from "./verify-claim.js";

/** macOS only: installed builds ship the helper as an extra resource; `pnpm build` compiles it. */
export function macAppsHelperPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "mac-apps", "rakazo-mac-apps")
    : path.join(app.getAppPath(), "build", "mac-apps", "rakazo-mac-apps");
}

export function registerMacApps() {
  const helper = macAppsHelperPath();
  const report = (error: unknown) =>
    reportDesktopError(error, "desktop.ipc", { "ipc.channel": "macApps" });
  const macApps = createMacApps({
    handlers: macAppHandlers,
    // The renderer can invoke both IPC methods. Confirm its claim directly with the
    // configured server using the main process's unique ticket as the attempt ID.
    verifyClaim: async (page, request, attemptId, signal) => {
      if (!page.senderFrame) return false;
      return verifyMacClaim(page.senderFrame.url, request, attemptId, signal, (url, init) =>
        page.sender.session.fetch(url, {
          ...init,
          bypassCustomProtocolHandlers: true,
          headers: { ...serverHeadersFor(url, desktop.currentSetup), ...init.headers },
        }),
      );
    },
    helper: (kind, command, input, signal) =>
      runMacHelper(
        (args) => spawn(helper, args, { stdio: "pipe", timeout: MAC_HELPER_TIMEOUT_MS }),
        kind,
        command,
        input,
        report,
        signal,
      ),
    stillFromApp: (event) => sentFrom("app", event),
    report,
  });
  handleIpc("desktop.macApps.cancel", (event, id) => macApps.cancel(event, id));
  handleIpc("desktop.macApps.prepare", (event, request) => macApps.prepare(event, request));
  handleIpc("desktop.macApps.perform", (event, ticket) => macApps.perform(event, ticket));
}
