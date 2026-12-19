import path from "node:path";
import { pathToFileURL } from "node:url";
import type { WebContents } from "electron";
import { app, BrowserWindow, nativeTheme, screen, shell } from "electron";
import { desktopDirection, desktopLocale, t } from "../i18n.js";
import type { IpcCaller } from "../ipc/ipc.js";
import { floatingWindow } from "./point-ask-window.js";

const url = pathToFileURL(path.join(import.meta.dirname, "point-permission.html")).href;
let dragItem: Electron.Item | undefined;
let guide: BrowserWindow | null = null;

export function fromPointPermission(event: IpcCaller) {
  return (
    guide !== null &&
    !guide.isDestroyed() &&
    event.sender === guide.webContents &&
    event.senderFrame === event.sender.mainFrame &&
    event.senderFrame?.url === url
  );
}

export function closePointPermission() {
  guide?.destroy();
  guide = null;
}

export async function openPointPermission(kind: "accessibility" | "screen", sender: WebContents) {
  const parent = BrowserWindow.fromWebContents(sender);
  if (!parent?.isFocused()) return;
  closePointPermission();
  const area = screen.getDisplayMatching(parent.getBounds()).workArea;
  const width = 310;
  const height = 154;
  const win = floatingWindow(
    {
      width,
      height,
      x: Math.round(area.x + (area.width - width) / 2),
      y: area.y + area.height - height - 20,
      title: t("Point and Ask"),
    },
    "point-permission.cjs",
    "pop-up-menu",
  );
  guide = win;
  const close = () => win.destroy();
  parent.once("focus", close);
  parent.once("closed", close);
  sender.once("did-start-navigation", close);
  let returnToApp = false;
  win.on("close", () => {
    returnToApp = true;
  });
  win.on("closed", () => {
    parent.off("focus", close);
    parent.off("closed", close);
    sender.off("did-start-navigation", close);
    if (guide === win) {
      guide = null;
      dragItem = undefined;
      if (returnToApp && !parent.isDestroyed()) parent.focus();
    }
  });
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const pane = kind === "accessibility" ? "Privacy_Accessibility" : "Privacy_ScreenCapture";
  try {
    const file = path.resolve(app.getPath("exe"), "../../..");
    const [icon] = await Promise.all([
      app.getFileIcon(file),
      win.loadURL(url),
      shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane}`),
    ]);
    if (guide !== win || win.isDestroyed()) return;
    if (file.endsWith(".app")) dragItem = { file, icon };
    win.webContents.send("point.guide", {
      name: path.basename(file, ".app"),
      icon: icon.toDataURL(),
      dir: desktopDirection(),
      lang: desktopLocale(),
      theme: nativeTheme.shouldUseDarkColors ? "dark" : "light",
      instruction: t("Drag the app into the list and turn it on."),
      done: t("Return to Rakazo"),
    });
    win.showInactive();
  } catch (error) {
    if (!win.isDestroyed()) win.destroy();
    throw error;
  }
}

export function dragPointApp(sender: WebContents) {
  const win = guide;
  if (!dragItem || !win || win.isDestroyed() || win.webContents !== sender) return;
  sender.startDrag(dragItem);
  // Keep the native drag source alive until focus returns, but clear the guide immediately.
  if (!win.isDestroyed()) win.hide();
}
