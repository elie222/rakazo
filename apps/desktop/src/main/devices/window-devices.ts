import { bestEffort } from "@rakazo/logging";
import type { BrowserWindow } from "electron";
import { desktop } from "../desktop-state.js";
import { serverHeadersFor } from "../setup/setup-config.js";
import type { UserDeviceAccess } from "./user-device.js";
import { createUserDeviceAccess } from "./user-device.js";

/** Focus decides who may start work. Each connection lives until its window closes. */
export function createWindowDevices(
  deps: Omit<
    Parameters<typeof createUserDeviceAccess>[0],
    "serverHeaders" | "fetch" | "onLocalMcpChange"
  >,
) {
  const connections = new Map<BrowserWindow, UserDeviceAccess>();
  /** Windows whose list changed while another had focus, when their page may not read it. */
  const changed = new Set<BrowserWindow>();
  const sendChange = (win: BrowserWindow) => win.webContents.send("desktop.device.localMcpChanged");
  return {
    select(origin: string | null) {
      const win = desktop.mainWindow;
      if (!win || win.isDestroyed()) return undefined;
      const existing = connections.get(win);
      if (!origin) {
        if (existing) void bestEffort("disconnect paired computer", existing.select(null));
        return undefined;
      }
      if (existing) {
        if (changed.delete(win)) sendChange(win);
        void bestEffort("reconnect paired computer", existing.select(origin));
        // Sign-in may have finished while another server was selected.
        if (desktop.userDevices !== existing)
          void bestEffort("pair this window after sign-in", existing.pair());
        return existing;
      }
      const setup = desktop.currentSetup;
      const session = win.webContents.session;
      const access = createUserDeviceAccess({
        ...deps,
        isActive: () =>
          !desktop.quitting &&
          desktop.mainWindow === win &&
          !win.isDestroyed() &&
          (deps.isActive?.() ?? true),
        serverHeaders: (url) => serverHeadersFor(url, setup),
        onLocalMcpChange: () => {
          if (win.isDestroyed()) return;
          if (desktop.mainWindow === win) sendChange(win);
          else changed.add(win);
        },
        fetch: (url, init) => session.fetch(url, { ...init, bypassCustomProtocolHandlers: true }),
      });
      connections.set(win, access);
      win.once("closed", () => {
        connections.delete(win);
        changed.delete(win);
        access.close();
        if (desktop.userDevices === access) desktop.userDevices = undefined;
      });
      void bestEffort("connect this window to its server", access.select(origin));
      return access;
    },
    close() {
      for (const access of connections.values()) access.close();
      connections.clear();
    },
  };
}
