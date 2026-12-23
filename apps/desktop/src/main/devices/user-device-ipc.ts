import type { RakazoDesktopDevice } from "@rakazo/contracts";
import { BrowserEgressHosts, Id } from "@rakazo/contracts";
import { dialog } from "electron";
import { desktop, deviceServerOrigin } from "../desktop-state.js";
import { t } from "../i18n.js";
import type { IpcCaller } from "../ipc/ipc.js";
import { handleIpc, sentFrom } from "../ipc/ipc.js";
import { deviceName } from "./user-device.js";

export async function confirmBrowserEgress(
  server: string,
  botName: string,
  hosts: readonly string[],
) {
  const win = desktop.mainWindow;
  if (!win || win.isDestroyed()) return false;
  const { response } = await dialog.showMessageBox(win, {
    type: "question",
    message: t("Let a bot browse through this computer?"),
    detail: [
      botName,
      server,
      ...(hosts.length > 0 ? ["", t("Approved sites"), ...hosts] : []),
    ].join("\n"),
    buttons: [t("Cancel"), t("Allow")],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  return response === 1;
}

export function registerUserDeviceIpc() {
  const deviceOrigin = (event: IpcCaller) => (sentFrom("app", event) ? deviceServerOrigin() : null);
  const deviceState = async (origin: string | null): Promise<RakazoDesktopDevice | null> => {
    const state = origin === null ? null : desktop.userDevices?.state(origin);
    return state ? { ...state, name: await deviceName() } : null;
  };
  handleIpc("desktop.device.state", (event) => deviceState(deviceOrigin(event)));
  handleIpc("desktop.device.setAllowed", async (event, allowed) => {
    const origin = deviceOrigin(event);
    if (origin === null || typeof allowed !== "boolean") return null;
    await desktop.userDevices?.setAllowed(origin, allowed);
    return deviceState(deviceOrigin(event));
  });
  handleIpc("desktop.device.localMcpServers", async (event) => {
    const origin = deviceOrigin(event);
    return origin === null ? [] : ((await desktop.userDevices?.localMcpServers(origin)) ?? []);
  });
  handleIpc("desktop.device.removeLocalMcpServer", async (event, id) => {
    const origin = deviceOrigin(event);
    if (origin !== null && typeof id === "string")
      await desktop.userDevices?.removeLocalMcpServer(origin, id);
  });
  handleIpc("desktop.device.setBrowserEgress", async (event, botId, hosts) => {
    const origin = deviceOrigin(event);
    const id = Id.safeParse(botId);
    const approved = BrowserEgressHosts.safeParse(hosts);
    if (origin === null || !id.success || !approved.success) return null;
    return (await desktop.userDevices?.setBrowserEgress(origin, id.data, approved.data)) ?? null;
  });
}
