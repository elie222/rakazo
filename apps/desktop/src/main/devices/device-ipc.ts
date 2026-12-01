import type { RakazoDesktopDevice } from "@rakazo/contracts";
import { desktop } from "../desktop-state.js";
import type { IpcCaller } from "../ipc/ipc.js";
import { handleIpc, sentFrom } from "../ipc/ipc.js";
import { remoteServerOrigin } from "../windows/app-window.js";
import { deviceName } from "./user-device.js";

export function registerDeviceIpc(): void {
  /** The remote server the app window shows; null for the local stack, or once the window moved on. */
  const remoteDeviceOrigin = (event: IpcCaller) =>
    sentFrom("app", event) ? remoteServerOrigin() : null;
  const deviceState = async (origin: string | null): Promise<RakazoDesktopDevice | null> => {
    const state = origin === null ? null : desktop.userDevices?.state(origin);
    return state ? { ...state, name: await deviceName() } : null;
  };
  handleIpc("desktop.device.state", (event) => deviceState(remoteDeviceOrigin(event)));
  const handleGrant =
    (method: "screenObserve" | "screenAct" | "execute") =>
    (event: IpcCaller, deviceId: unknown, allowed?: unknown) => {
      const origin = remoteDeviceOrigin(event);
      if (
        !origin ||
        typeof deviceId !== "string" ||
        (allowed !== undefined && typeof allowed !== "boolean")
      )
        return null;
      return (
        desktop.userDevices?.actionGrant(
          method,
          origin,
          allowed,
          () =>
            remoteDeviceOrigin(event) === origin &&
            desktop.userDevices?.state(origin)?.deviceId === deviceId,
        ) ?? null
      );
    };
  handleIpc("desktop.device.observeGrant", handleGrant("screenObserve"));
  handleIpc("desktop.device.actGrant", handleGrant("screenAct"));
  handleIpc("desktop.device.shellGrant", handleGrant("execute"));
  handleIpc("desktop.device.setAllowed", async (event, allowed) => {
    const origin = remoteDeviceOrigin(event);
    if (origin === null || typeof allowed !== "boolean") return null;
    await desktop.userDevices?.setAllowed(origin, allowed);
    return deviceState(remoteDeviceOrigin(event));
  });
}
