import { spawn } from "node:child_process";
import path from "node:path";
import { secureHttpOrigin } from "@rakazo/contracts/network-host";
import { bestEffort } from "@rakazo/logging";
import { app, dialog } from "electron";
import { desktop } from "../desktop-state.js";
import { t } from "../i18n.js";
import { handleIpc, sentFrom } from "../ipc/ipc.js";
import { serverHeadersFor } from "../setup/setup-config.js";
import { reportDesktopError } from "../system/monitoring.js";
import { createMacAppConsent } from "./mac-app-consent.js";
import { macAppHandlers } from "./mac-app-handlers.js";
import type { MacAppHandlers } from "./mac-apps.js";
import { createMacApps, oneLine } from "./mac-apps.js";
import { MAC_HELPER_TIMEOUT_MS, runMacHelper } from "./mac-helper.js";
import { verifyMacClaim } from "./verify-claim.js";

/** macOS only: installed builds ship the helper as an extra resource; `pnpm build` compiles it. */
export function macAppsHelperPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "mac-apps", "rakazo-mac-apps")
    : path.join(app.getAppPath(), "build", "mac-apps", "rakazo-mac-apps");
}

async function ask(options: Electron.MessageBoxOptions) {
  const win =
    desktop.mainWindow !== null && !desktop.mainWindow.isDestroyed() ? desktop.mainWindow : null;
  const result = await (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options));
  return result.response === 1;
}

function macAppAccess(kind: keyof MacAppHandlers, host: string): [string, string] {
  switch (kind) {
    case "calendar":
      return [
        t("Let bots on {host} use Calendar?", { host }),
        t("They can read your events and add new ones."),
      ];
    case "reminders":
      return [
        t("Let bots on {host} use Reminders?", { host }),
        t("They can read your reminders, add new ones and mark them done."),
      ];
    case "notes":
      return [
        t("Let bots on {host} use Notes?", { host }),
        t("They can read your notes and create new ones."),
      ];
    case "messages":
      return [
        t("Let bots on {host} use Messages?", { host }),
        t("They can read your texts. You approve each text before it is sent."),
      ];
    case "contacts":
      return [t("Let bots on {host} use Contacts?", { host }), t("They can search your contacts.")];
    case "mail":
      return [
        t("Let bots on {host} use Mail?", { host }),
        t("They can search and read your email and save drafts."),
      ];
    case "location":
      return [
        t("Let bots on {host} see this Mac’s location?", { host }),
        t("They can see where this Mac is."),
      ];
  }
}

/** The trust boundary: only a click on Allow here lets a server's bots use one of the Mac's apps. */
function confirmMacAppAccess(host: string, kind: string) {
  if (!Object.hasOwn(macAppHandlers, kind)) return Promise.resolve(false);
  const [message, detail] = macAppAccess(kind as keyof MacAppHandlers, host);
  return ask({
    type: "question",
    message,
    detail: `${detail}\n\n${t("You can revoke access from the app menu.")}`,
    buttons: [t("Cancel"), t("Allow")],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
}

const PREVIEW_MAX = 500;

function confirmSend(origin: string, recipient: string, text: string) {
  const preview =
    text.length > PREVIEW_MAX
      ? `${text.slice(0, PREVIEW_MAX).replace(/[\uD800-\uDBFF]$/, "")}…`
      : text;
  return ask({
    type: "question",
    message: t("Send this text to {recipient}?", { recipient: oneLine(recipient) }),
    detail: `${preview}\n\n${t("From a bot on {host}", { host: new URL(origin).host })}`,
    buttons: [t("Cancel"), t("Send")],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
}

/** Ends this computer's access and the Mac app access for the app-managed local server. */
export async function revokeHostAccess(localOrigin: string) {
  await Promise.all([desktop.hostComputer?.revoke(), desktop.macAppConsent?.revoke(localOrigin)]);
}

export function registerMacApps(userDataDir: string, onChange: () => void) {
  const consent = createMacAppConsent({
    file: path.join(userDataDir, "mac-app-access.json"),
    confirm: confirmMacAppAccess,
    onChange,
  });
  desktop.macAppConsent = consent;
  void bestEffort("load Mac app access", consent.load());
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
    origin: (page) => (page.senderFrame ? secureHttpOrigin(page.senderFrame.url) : null),
    consent,
    confirmSend,
    report,
  });
  handleIpc("desktop.macApps.cancel", (event, id) => macApps.cancel(event, id));
  handleIpc("desktop.macApps.prepare", (event, request) => macApps.prepare(event, request));
  handleIpc("desktop.macApps.perform", (event, ticket) => macApps.perform(event, ticket));
}
