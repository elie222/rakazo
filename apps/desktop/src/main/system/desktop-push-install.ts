import { app, pushNotifications } from "electron";
import { permissionTarget } from "../desktop-state.js";
import { handleIpc } from "../ipc/ipc.js";
import { createDesktopPush, DESKTOP_PUSH_BUILD } from "./desktop-push.js";

/**
 * Notifications while the app is closed. main.ts imports this module for its effect, before
 * `ready`, which carries the notification a click launched the app from.
 */
const desktopPush = createDesktopPush({
  enabled: process.platform === "darwin" && DESKTOP_PUSH_BUILD,
  getTarget: permissionTarget,
  register: () => pushNotifications.registerForAPNSNotifications(),
});
app.once("ready", (_event, launchInfo) => desktopPush.launched(launchInfo));
handleIpc("desktop.push.token", (event) => desktopPush.token(event));
handleIpc("desktop.push.takeOpened", (event) => desktopPush.takeOpened(event));
