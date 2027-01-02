import { readFile, stat } from "node:fs/promises";
import type { RakazoDesktopPointAskSettings, RakazoDesktopPointAskState } from "@rakazo/contracts";
import { isPointAccelerator, LiveConsentSchema } from "@rakazo/contracts";
import { secureHttpOrigin } from "@rakazo/contracts/network-host";
import { bestEffort } from "@rakazo/logging";
import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  globalShortcut,
  nativeImage,
  powerMonitor,
  screen,
  systemPreferences,
} from "electron";
import { desktopBot } from "../desktop-bot.js";
import {
  appWindowTargets,
  desktop,
  pointAskTarget,
  pointAskWindow,
  SIGN_IN_ARGUMENT,
} from "../desktop-state.js";
import { t } from "../i18n.js";
import { handleIpc, sentFrom } from "../ipc/ipc.js";
import { registerDesktopTrayQuickAsk } from "../system/tray-quick-ask.js";
import type { ScreenPermissionApi } from "../this-computer/host-screen.js";
import { sessionLoading } from "../windows/app-window.js";
import { navigateWindowToDeepLink } from "../windows/deep-link.js";
import { revealSecondInstanceWindow } from "../windows/second-instance.js";
import { hyprctl, linuxDesktop } from "./linux.js";
import { createLinuxPlacer, grim } from "./linux-placer.js";
import { transcribeLive } from "./local-speech.js";
import type { PointAskPrefs } from "./point-ask-settings.js";
import {
  defaultPointPrefs,
  launchCommand,
  liveApproval,
  loadPointPrefs,
  pointShortcut,
  savePointPrefs,
} from "./point-ask-settings.js";
import { openPointAskWindow } from "./point-ask-window.js";
import type { PointBackend } from "./point-backend.js";
import { createPointBackend } from "./point-backend.js";
import { createPointController } from "./point-controller.js";
import { createPointOverlays } from "./point-overlays.js";
import { closePointPermission, dragPointApp, openPointPermission } from "./point-permission.js";
import { startPointTrigger } from "./point-trigger.js";

if (process.platform === "linux")
  app.commandLine.appendSwitch("enable-features", "GlobalShortcutsPortal");

async function iconImage(file: string): Promise<string | undefined> {
  if (/\.png$/i.test(file)) {
    const image = nativeImage.createFromPath(file);
    return image.isEmpty() ? undefined : image.resize({ width: 32, height: 32 }).toDataURL();
  }
  if (/\.svg$/i.test(file)) {
    if ((await stat(file)).size > 256_000) return undefined;
    return `data:image/svg+xml;base64,${(await readFile(file)).toString("base64")}`;
  }
  const image = await app.getFileIcon(file, { size: "small" });
  return image.isEmpty() ? undefined : image.toDataURL();
}

function targetUrl() {
  const url = desktop.currentTargetUrl;
  const main = desktop.mainWindow;
  const usable =
    url &&
    secureHttpOrigin(url) &&
    !desktop.quitting &&
    !desktop.replacedAppWindow &&
    !desktop.setupWindow &&
    !(main && appWindowTargets.get(main) !== url);
  return usable ? url : null;
}

function registerPointAsk(deps: {
  permissions: ScreenPermissionApi;
  resumeSetup: () => void;
  configureComputer: () => void;
  openInApp: (botId: string) => void;
}) {
  const platform = process.platform;
  const supportsLocalSpeech =
    platform === "darwin" && Number.parseInt(process.getSystemVersion?.() ?? "", 10) >= 26;
  let transcribing = false;
  const linux = platform === "linux" ? linuxDesktop(process.env) : null;
  const ownPids = new Set([process.pid]);
  const userData = app.getPath("userData");
  let prefs: PointAskPrefs = defaultPointPrefs(platform);
  const loaded = bestEffort("point.settings", loadPointPrefs(userData, prefs)).then((saved) => {
    if (saved) prefs = saved;
  });
  let changed = () => {};
  let helpers: PointBackend | null = null;
  let trigger: ReturnType<typeof startPointTrigger> = null;

  const placer = linux ? createLinuxPlacer(linux, process.pid) : null;
  const overlays = createPointOverlays({
    onGone: () => point.close("cancelled"),
    onReady: () => point.render(),
    placer,
  });

  function panel(): BrowserWindow | null {
    const win = pointAskWindow.current;
    return win && !win.isDestroyed() ? win : null;
  }

  function liveDeviceId(url: string | undefined) {
    if (!url || (platform !== "darwin" && platform !== "win32")) return;
    if (desktop.currentSetup?.mode === "new") {
      if (url !== desktop.localStack.webUrl()) return;
      if (desktop.hostComputer?.isEnabled()) return "this-computer";
    }
    const device = desktop.userDevices?.state(new URL(url).origin);
    return device?.allowed ? device.deviceId : undefined;
  }

  function withLiveDevice(state: RakazoDesktopPointAskState | null) {
    if (state?.phase !== "composing" || (!state.startLive && state.sources.length !== 1))
      return state;
    const deviceId = liveDeviceId(pointAskTarget()?.url);
    return deviceId
      ? {
          ...state,
          localSpeech: supportsLocalSpeech && state.startLive && prefs.localSpeech,
          liveApp: point.liveApp(),
          liveAlternate: point.liveAlternate(),
          liveDeviceId: deviceId,
        }
      : state;
  }

  function createWindow(url: string) {
    const win = openPointAskWindow(url, sessionLoading(url));
    win.webContents.on("did-finish-load", () => {
      if (panel() !== win) return;
      if (pointAskTarget()) point.sendState();
      else point.invalidate();
    });
    win.webContents.on("did-navigate-in-page", (_event, _url, main) => {
      if (main && panel() === win && !pointAskTarget()) point.invalidate();
    });
    win.on("blur", () => point.panelBlurred(win));
    win.on("closed", () => point.panelClosed(win));
    return win;
  }

  const point = createPointController({
    platform,
    wayland: linux !== null && linux !== "x11",
    ownPids,
    permissions: deps.permissions,
    placer,
    overlays,
    displays: () => screen.getAllDisplays(),
    displayNear: (rect) => screen.getDisplayMatching(rect),
    ownFrames: () =>
      (linux && linux !== "x11" ? [] : BrowserWindow.getAllWindows())
        .filter((win) => win.isVisible() && !win.isMinimized())
        .map((win) => win.getBounds()),
    pointer: () => screen.getCursorScreenPoint(),
    async confirmLive(app, standalone, owner, consent) {
      const win = panel();
      if (!win || win.isDestroyed() || !win.isVisible()) return false;
      const target = pointAskTarget();
      if (!target) return false;
      const names = consent?.recipients.map((r) => r.name).join(", ") || t("your voice provider");
      const { key, remembered } = liveApproval(
        prefs,
        new URL(target.url).origin,
        owner,
        standalone ? consent : undefined,
      );
      if (remembered) return prefs.handsFree ? "handsFree" : true;
      const { response, checkboxChecked } = await dialog.showMessageBox(win, {
        type: "question",
        message:
          key || !app
            ? t("Allow {provider} to control apps when you start Live?", { provider: names })
            : standalone
              ? t(
                  "Allow your voice provider to read and control apps you switch to during this session, starting with {app}?",
                  { app },
                )
              : t("Let your voice provider read and control {app} while you talk?", { app }),
        detail:
          (standalone && supportsLocalSpeech && prefs.localSpeech
            ? t(
                "{provider} receives your commands as text and can read and control apps, including seeing images of their windows. Audio stays on this Mac unless you turn off local transcription. You can forget this approval in Live control settings.",
                { provider: names },
              )
            : key && !app
              ? t(
                  "{provider} receives your audio and can read and control apps you ask Live to open, including seeing images of their windows. You can forget this approval in Live control settings.",
                  { provider: names },
                )
              : key
                ? t(
                    "Live starts with {app} and can switch apps. {provider} receives your audio, window text and images of app windows. This applies to future Live sessions on this device. You can forget this approval in Live control settings.",
                    { app, provider: names },
                  )
                : t(
                    "It will receive your audio and window text, and may see images of the whole app window.",
                  )) +
          (key
            ? "\n\n" +
              t(
                "Hands-free Live can switch apps, click and fill empty fields without asking. Nearby voices or misleading screens could trigger actions.",
              )
            : ""),
        ...(key
          ? {
              checkboxLabel: t("Allow hands-free Live on this device"),
              checkboxChecked: false,
            }
          : {}),
        buttons: [t("Cancel"), key ? t("Allow and start Live") : t("Start live control")],
        cancelId: 0,
        defaultId: 0,
        noLink: true,
      });
      if (response !== 1 || win.isDestroyed() || !win.isVisible() || panel() !== win) return false;
      const handsFree = !!key && checkboxChecked === true;
      if (key) await updatePrefs("settings", { ...prefs, liveConsent: key, handsFree });
      return handsFree ? "handsFree" : true;
    },
    locked: () => powerMonitor.getSystemIdleState(1) === "locked",
    enabled: () => prefs.shortcut,
    targetUrl,
    backend: () => (helpers ??= createPointBackend({ platform, ownPids })),
    panel,
    takePanel() {
      const win = panel();
      pointAskWindow.current = null;
      return win;
    },
    panelFor(url, spare) {
      const kept = spare ? null : panel();
      const ready = kept && (kept.webContents.isLoading() || pointAskTarget());
      if (kept && ready && appWindowTargets.get(kept) === url) return kept;
      kept?.destroy();
      return createWindow(url);
    },
    panelUrl: (win) => appWindowTargets.get(win as BrowserWindow),
    send: (state) =>
      pointAskTarget()?.webContents.send("desktop.pointAsk.state", withLiveDevice(state)),
    shoot: async (display, size, signal) =>
      placer
        ? [
            {
              display_id: String(display.id),
              thumbnail: nativeImage.createFromBuffer(
                await grim(await placer.layout(display.bounds, display.bounds), signal),
              ),
            },
          ]
        : desktopCapturer.getSources({ types: ["screen"], thumbnailSize: size }),
    icon: iconImage,
    bot: desktopBot,
    reducedMotion: () => systemPreferences.getAnimationSettings().prefersReducedMotion,
    savedPanel: () => prefs.panel,
    savePanel(at) {
      prefs = { ...prefs, panel: at };
      void bestEffort("point.panel.save", savePointPrefs(userData, prefs));
    },
  });

  function settings(): RakazoDesktopPointAskSettings {
    const { shortcut, accelerator, tray, liveShortcut } = prefs;
    return {
      shortcut,
      accelerator,
      tray,
      liveShortcut,
      localSpeech: supportsLocalSpeech ? !!prefs.localSpeech : undefined,
      liveRemembered: Boolean(prefs.liveConsent),
      liveHandsFree: prefs.handsFree,
      registered: hotkey.active,
      setup: prefs.setup,
      ...(platform === "darwin"
        ? {
            permissions: {
              accessibility: deps.permissions.isTrustedAccessibilityClient(false),
              screen: deps.permissions.getMediaAccessStatus("screen") === "granted",
            },
          }
        : {}),
      ...(linux ? { command: launchCommand(process.env, process.execPath) } : {}),
    };
  }

  function activate() {
    if (prefs.setup === "intro" || prefs.setup === "permissions") {
      if (!targetUrl()) return;
      if (!hotkey.active && prefs.shortcut && hotkey.bind(prefs)) changed();
      deps.resumeSetup();
      return;
    }
    return point.activate();
  }

  const supportsLive = platform === "darwin" || platform === "win32";
  function startLive(mode: "pointer" | "pick") {
    const url = targetUrl();
    if (!url || powerMonitor.getSystemIdleState(1) === "locked") return;
    if (point.phase !== null) point.close("closed");
    const { permissions } = settings();
    if (!liveDeviceId(url) || (permissions && (!permissions.accessibility || !permissions.screen)))
      return deps.configureComputer();
    void point.activate(false, mode);
  }

  const hotkey = pointShortcut(
    globalShortcut,
    () => {
      if (supportsLive && prefs.liveShortcut) return startLive("pointer");
      return activate();
    },
    () => trigger !== null,
  );

  handleIpc("desktop.pointPermission.drag", (event) => dragPointApp(event.sender));
  handleIpc("desktop.pointOverlay.pointer", (event, x, y, add) =>
    point.pointer(overlays.displayOf(event.sender), x, y, add),
  );
  handleIpc("desktop.pointOverlay.region", (event, ...values) =>
    point.region(overlays.displayOf(event.sender), values),
  );
  handleIpc("desktop.pointOverlay.key", (_event, key, text) => point.key(key, text));
  handleIpc("desktop.pointAskSettings.get", () => loaded.then(settings), settings);
  handleIpc("desktop.pointAskSettings.setup", async (event, action, accelerator) => {
    if (action === "forgetLive") {
      if (point.state()?.startLive) point.close("closed");
      return updatePrefs("settings", { ...prefs, liveConsent: undefined, handsFree: undefined });
    }
    if (action === "close") {
      closePointPermission();
      return settings();
    }
    if (action === "accessibility" || action === "screen") {
      if (platform !== "darwin") return null;
      if (!settings().permissions?.[action]) await openPointPermission(action, event.sender);
      return settings();
    }
    if (action === "try") {
      if (!isPointAccelerator(accelerator) || !desktop.mainWindow?.isFocused()) return null;
      return updatePrefs("setup", {
        ...prefs,
        shortcut: true,
        accelerator,
        setup: prefs.setup === "permissions" ? "permissions" : "intro",
      });
    }
    if (action === "dismiss" && !prefs.setup)
      return updatePrefs("settings", { ...prefs, setup: "dismissed" });
    if (action === "continue" && prefs.setup === "intro" && platform === "darwin") {
      return updatePrefs("setup", { ...prefs, setup: "permissions" });
    }
    if (
      (action === "finish" && settings().permissions?.accessibility) ||
      (action === "continue" && prefs.setup === "intro" && platform !== "darwin")
    ) {
      if (!desktop.mainWindow?.isFocused()) return null;
      closePointPermission();
      const saved = await updatePrefs("setup", { ...prefs, setup: "done" });
      if (saved && sentFrom("app", event) && desktop.mainWindow?.isFocused()) {
        desktop.mainWindow.hide();
        await point.activate(true);
      }
      return saved;
    }
    return null;
  });
  handleIpc("desktop.pointAskSettings.set", async (_event, value) => {
    if (!value || typeof value !== "object") return null;
    const { shortcut, accelerator, tray, liveShortcut, localSpeech } = value as Record<
      string,
      unknown
    >;
    if (typeof shortcut !== "boolean" || typeof tray !== "boolean") return null;
    if (!isPointAccelerator(accelerator)) return null;
    return updatePrefs("settings", {
      ...prefs,
      localSpeech:
        supportsLocalSpeech &&
        (localSpeech === undefined ? prefs.localSpeech : localSpeech === true),
      liveShortcut: supportsLive && liveShortcut === true,
      shortcut,
      accelerator,
      tray,
      ...(!shortcut && (prefs.setup === "intro" || prefs.setup === "permissions")
        ? { setup: "dismissed" }
        : {}),
    });
  });

  async function updatePrefs(source: "setup" | "settings", next: PointAskPrefs) {
    const rebind = hotkey.needsRebind(source, prefs, next);
    if (rebind && !hotkey.bind(next)) {
      hotkey.bind(prefs);
      return null;
    }
    prefs = next;
    changed();
    if (rebind) {
      trigger?.rebind();
      point.reconcile();
    }
    await savePointPrefs(userData, prefs);
    return settings();
  }
  handleIpc("desktop.pointAsk.transcribe", async (_event, language, pcm) => {
    if (!supportsLocalSpeech || !prefs.localSpeech || !point.state()?.startLive || transcribing)
      return null;
    transcribing = true;
    try {
      return await transcribeLive(language, pcm);
    } finally {
      transcribing = false;
    }
  });
  handleIpc("desktop.pointAsk.state", () => withLiveDevice(point.state()));
  handleIpc("desktop.pointAsk.setBots", (_event, list, current, scope) =>
    point.setBots(list, current, scope),
  );
  handleIpc("desktop.pointAsk.shareWindow", (_event, id, enabled, consent) => {
    if (consent === undefined) return point.shareWindow(id, enabled);
    const parsed = LiveConsentSchema.safeParse(consent);
    if (!parsed.success) throw new Error("Invalid Live control consent.");
    return point.shareWindow(id, enabled, parsed.data);
  });
  handleIpc("desktop.pointAsk.highlight", (_event, id, label, window) =>
    point.highlight(id, label, window),
  );
  handleIpc("desktop.pointAsk.layout", (_event, height) => point.layout(height));
  handleIpc("desktop.pointAsk.sent", (_event, id) => point.sent(id));
  handleIpc("desktop.pointAsk.close", () => point.invalidate(true));
  handleIpc("desktop.pointAsk.openInApp", (_event, id) => {
    if (!point.knows(id)) return;
    point.close("closed");
    deps.openInApp(id);
  });

  powerMonitor.on("lock-screen", () => point.close("locked"));
  powerMonitor.on("suspend", () => point.close("suspended"));
  screen.on("display-added", point.displaysChanged);
  screen.on("display-removed", point.displaysChanged);
  screen.on("display-metrics-changed", point.displaysChanged);
  app.once("will-quit", () => {
    point.close("closed");
    hotkey.bind({ ...prefs, shortcut: false });
    trigger?.stop();
    helpers?.stop();
    overlays.dispose();
  });

  return {
    activate,
    startLive: supportsLive ? () => startLive("pick") : undefined,
    liveShortcut: () => prefs.liveShortcut === true,
    accelerator: () => (hotkey.active ? prefs.accelerator : undefined),
    inTray: () => prefs.tray,
    onChange(refresh: () => void) {
      changed = refresh;
    },
    start() {
      void bestEffort(
        "point.settings",
        loaded.then(() => {
          if (desktop.quitting) return;
          trigger ??= linux
            ? startPointTrigger({
                desktop: linux,
                env: process.env,
                pid: process.pid,
                command: launchCommand(process.env, process.execPath),
                accelerator: () => (prefs.shortcut ? prefs.accelerator : null),
                activate,
                hyprctl: (request) => hyprctl(request, AbortSignal.timeout(1_000)),
              })
            : null;
          hotkey.bind(prefs);
          changed();
          point.reconcile();
        }),
      );
    },
  };
}

export function registerTrayAndPointAsk(
  reopen: (focusComposer: boolean, afterOpen?: (win: BrowserWindow) => void) => void,
  permissions: ScreenPermissionApi,
) {
  function showApp(afterOpen: (win: BrowserWindow) => void) {
    const win = desktop.mainWindow;
    if (win && !win.isDestroyed()) {
      clearTimeout(desktop.warmWindowTimer);
      revealSecondInstanceWindow(win);
      afterOpen(win);
    } else reopen(false, afterOpen);
  }
  const pointAsk = registerPointAsk({
    permissions,
    configureComputer: () => showApp((win) => win.webContents.send("desktop.settings.computer")),
    resumeSetup: () => showApp((win) => win.webContents.send("desktop.pointAskSettings.open")),
    openInApp: (botId) =>
      showApp((win) =>
        navigateWindowToDeepLink(win, { botId, search: "", hash: "" }, desktop.currentTargetUrl),
      ),
  });
  const tray = registerDesktopTrayQuickAsk(reopen, { pointAsk });
  return {
    refreshMenu: tray.refreshMenu,
    /** At sign-in the icon comes first: a slow server cannot delay it, and without it the window shows. */
    openFirstWindow<T>(open: () => T): T {
      if (process.argv.includes(SIGN_IN_ARGUMENT)) {
        tray.startTray();
        if (!desktop.trayReady) desktop.launchHidden = false;
      }
      return open();
    },
    startTray() {
      desktop.launchHidden = false;
      pointAsk.start();
      tray.startTray();
      return pointAsk.activate;
    },
  };
}
