const { contextBridge, ipcRenderer } = require("electron");

// A sandboxed preload can only require electron, so channels are named here as literals.
// ipc-channels.ts lists who may call each one; ipc-channels.test.ts fails when the two disagree.

/** Listen for a main-process signal without handing the IPC event to the renderer. */
function subscribe(channel) {
  return (listener) => {
    const handler = () => listener();
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  };
}

/** Forward only the first payload, never the IPC event or extra arguments. */
function subscribePayload(channel) {
  return (listener) => {
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.off(channel, handler);
  };
}

// A tray click can reach the preload before the Shell mounts its Settings listener.
function queuedSignal(channel) {
  const listeners = new Set();
  let pending = false;
  ipcRenderer.on(channel, () => {
    pending = listeners.size === 0;
    for (const listener of listeners) listener();
  });
  return (listener) => {
    listeners.add(listener);
    if (pending) {
      pending = false;
      listener();
    }
    return () => listeners.delete(listener);
  };
}
const onSetup = queuedSignal("desktop.pointAskSettings.open");

if (
  process.platform === "darwin" &&
  process.argv.includes("--rakazo-mini-chat") &&
  ["https:", "http:"].includes(window.location?.protocol)
) {
  const spaceKey = "rakazo:space-id";
  const reportSpace = () => {
    let spaceId = null;
    try {
      spaceId = window.localStorage.getItem(spaceKey);
    } catch {
      // Storage may be disabled, just as in the web app's selectedSpaceId().
    }
    void ipcRenderer.invoke("desktop.miniChat.space", spaceId).catch(() => {
      // If the new Space could not be bound, keep its notifications in the page.
      setHandoff(false);
    });
  };
  window.addEventListener("DOMContentLoaded", reportSpace, { once: true });
  window.addEventListener("rakazo:space-selected", reportSpace);
  window.addEventListener("storage", (event) => {
    if (event.key === spaceKey || event.key === null) reportSpace();
  });

  // The app can run an older web build. Hand off only a reply it has already decided to show.
  const request = `rakazo:mini-chat-${crypto.getRandomValues(new Uint32Array(4)).join("-")}`;
  let ready = false;
  window.addEventListener(request, (event) => {
    if (!ready || !event.cancelable || typeof event.detail !== "string") return;
    try {
      const { tag, body, title } = JSON.parse(event.detail);
      if (typeof tag !== "string" || !/^[a-zA-Z0-9_-]{1,256}(:completion)?$/.test(tag)) return;
      if (typeof body !== "string" || !body.trim() || typeof title !== "string") return;
      if (ipcRenderer.sendSync("desktop.miniChat.alert", tag, body, title) === true)
        event.preventDefault();
    } catch {
      // A failed handoff leaves the browser notification intact.
    }
  });
  const setHandoff = (enabled) => {
    const next = enabled === true;
    if (ready === next) return;
    ready = next;
    if (!ready) {
      window.dispatchEvent(new Event(`${request}-restore`));
      return;
    }
    try {
      contextBridge.executeInMainWorld({ func: handOffReplies, args: [request] });
    } catch {
      ready = false;
    }
  };
  ipcRenderer.on("desktop.miniChat.ready", (_event, enabled) => setHandoff(enabled));
}

// Runs in the page, without access to IPC or the preload's closure.
function handOffReplies(name) {
  const Native = window.Notification;
  if (typeof Native !== "function") return;
  const wrapped = new Proxy(Native, {
    construct(target, args, newTarget) {
      let delivered = false;
      try {
        const { silent, requireInteraction, tag, body } = args[1] ?? {};
        if (
          newTarget === wrapped &&
          target.permission === "granted" &&
          silent === true &&
          !requireInteraction &&
          typeof args[0] === "string" &&
          args[0].length <= 512 &&
          typeof tag === "string" &&
          typeof body === "string"
        ) {
          const detail = JSON.stringify({
            tag,
            body: body.slice(0, 1024).toWellFormed(),
            title: args[0],
          });
          delivered = !window.dispatchEvent(new CustomEvent(name, { cancelable: true, detail }));
        }
      } catch {
        // Fall through to the standard constructor if the handoff is unavailable.
      }
      if (!delivered) return Reflect.construct(target, args, newTarget);
      // The app holds each notification until its onclose runs.
      const notice = {
        close() {
          const closed = this.onclose;
          this.onclick = this.onclose = null;
          closed?.call(this, new Event("close"));
        },
      };
      queueMicrotask(() => notice.close());
      return notice;
    },
  });
  window.addEventListener(
    `${name}-restore`,
    () => {
      if (window.Notification === wrapped) window.Notification = Native;
    },
    { once: true },
  );
  window.Notification = wrapped;
}

contextBridge.exposeInMainWorld("rakazoDesktop", {
  platform: process.platform,
  nativeWindowFrame: process.platform !== "darwin",
  openCheckout: (url) => ipcRenderer.invoke("desktop.checkout.open", url),
  clipboard: {
    writeText: (text) => ipcRenderer.invoke("desktop.clipboard.write", text),
  },
  appIcon: {
    get: () => ipcRenderer.invoke("desktop.appIcon.get"),
    set: (icon) => ipcRenderer.invoke("desktop.appIcon.set", icon),
  },
  pointAskSettings: {
    onSetup,
    setup: (action, accelerator) =>
      ipcRenderer.invoke("desktop.pointAskSettings.setup", action, accelerator),
    get: () => ipcRenderer.invoke("desktop.pointAskSettings.get"),
    set: (prefs) => ipcRenderer.invoke("desktop.pointAskSettings.set", prefs),
  },
  appearance: {
    set: (preference) => ipcRenderer.invoke("desktop.appearance.set", preference),
  },
  badge: {
    set: (count) => ipcRenderer.invoke("desktop.badge.set", count),
  },
  ...(process.platform === "darwin" && {
    tray: {
      setRecentBots: (bots) => ipcRenderer.invoke("desktop.tray.setRecentBots", bots),
      onOpenBot: subscribePayload("desktop.tray.openBot"),
    },
  }),
  bots: {
    quitAndStopAvailable: () => ipcRenderer.invoke("desktop.bots.quitAndStopAvailable"),
    quitAndStop: () => ipcRenderer.invoke("desktop.bots.quitAndStop"),
  },
  computer: {
    managesHostChoice: true,
    requestAccess: () => ipcRenderer.invoke("desktop.computer.requestAccess"),
    revokeAccess: () => ipcRenderer.invoke("desktop.computer.revokeAccess"),
    onConfigure: subscribe("desktop.computer.configure"),
  },
  server: {
    change: () => ipcRenderer.invoke("desktop.server.change"),
    saved: () => ipcRenderer.invoke("desktop.server.saved"),
    openWindow: (serverUrl) => ipcRenderer.invoke("desktop.server.openWindow", serverUrl),
    switch: (serverUrl) => ipcRenderer.invoke("desktop.server.switch", serverUrl),
  },
  settings: {
    onOpen: queuedSignal("desktop.settings.open"),
    onComputer: queuedSignal("desktop.settings.computer"),
  },
  device: {
    state: () => ipcRenderer.invoke("desktop.device.state"),
    setAllowed: (allowed) => ipcRenderer.invoke("desktop.device.setAllowed", allowed),
    setBrowserEgress: (botId, hosts) =>
      ipcRenderer.invoke("desktop.device.setBrowserEgress", botId, hosts),
  },
  locale: {
    set: (locale) => ipcRenderer.invoke("desktop.locale.set", locale),
  },
  menu: {
    onCommand: subscribePayload("desktop.menu.command"),
  },
  monitoring: {
    enabled: () => ipcRenderer.invoke("desktop.monitoring.enabled"),
  },
  passkeys: {
    rpIds: () => ipcRenderer.invoke("desktop.passkeys.rpIds"),
  },
  phoneAccess: {
    state: () => ipcRenderer.invoke("desktop.phoneAccess.state"),
    update: (config) => ipcRenderer.invoke("desktop.phoneAccess.update", config),
  },
  // Only builds signed for push should advertise it to the server.
  ...(process.platform === "darwin" && process.argv.includes("--rakazo-desktop-push")
    ? {
        push: {
          token: () => ipcRenderer.invoke("desktop.push.token"),
          takeOpened: () => ipcRenderer.invoke("desktop.push.takeOpened"),
        },
      }
    : {}),
  // Only macOS ships a system recognizer helper; elsewhere dictation keeps its provider path.
  ...(process.platform === "darwin"
    ? {
        speech: {
          start: (language, session) =>
            ipcRenderer.invoke("desktop.speech.start", language, session),
          stop: (session) => ipcRenderer.invoke("desktop.speech.stop", session),
          abort: (session) => ipcRenderer.invoke("desktop.speech.abort", session),
          onEvent: subscribePayload("desktop.speech.event"),
        },
      }
    : {}),
  // The Mac's own apps answer through a macOS helper.
  ...(process.platform === "darwin" && process.argv.includes("--rakazo-mac-apps")
    ? {
        macApps: {
          cancel: (id) => ipcRenderer.invoke("desktop.macApps.cancel", id),
          prepare: (request) => ipcRenderer.invoke("desktop.macApps.prepare", request),
          perform: (ticket) => ipcRenderer.invoke("desktop.macApps.perform", ticket),
        },
      }
    : {}),
  // Main starts the window with this argument where it can install pages as apps.
  ...(process.argv.includes("--rakazo-page-apps")
    ? {
        pageApps: {
          install: (input) => ipcRenderer.invoke("desktop.pageApps.install", input),
          installed: () => ipcRenderer.invoke("desktop.pageApps.installed"),
          open: (appId) => ipcRenderer.invoke("desktop.pageApps.open", appId),
          uninstall: (appId) => ipcRenderer.invoke("desktop.pageApps.uninstall", appId),
        },
      }
    : {}),
  ...(process.argv.includes("--rakazo-point-ask")
    ? {
        pointAsk: {
          state: () => ipcRenderer.invoke("desktop.pointAsk.state"),
          onState: subscribePayload("desktop.pointAsk.state"),
          setBots: (bots, current, owner) =>
            ipcRenderer.invoke("desktop.pointAsk.setBots", bots, current, owner),
          transcribe: (language, pcm) =>
            ipcRenderer.invoke("desktop.pointAsk.transcribe", language, pcm),
          shareWindow: (id, enabled, consent) =>
            ipcRenderer.invoke("desktop.pointAsk.shareWindow", id, enabled, consent),
          highlight: (id, label, window) =>
            ipcRenderer.invoke("desktop.pointAsk.highlight", id, label, window),
          layout: (height) => ipcRenderer.invoke("desktop.pointAsk.layout", height),
          sent: (session) => ipcRenderer.invoke("desktop.pointAsk.sent", session),
          close: () => ipcRenderer.invoke("desktop.pointAsk.close"),
          openInApp: (botId) => ipcRenderer.invoke("desktop.pointAsk.openInApp", botId),
        },
      }
    : {}),
  window: {
    close: () => ipcRenderer.invoke("desktop.window.close"),
    minimize: () => ipcRenderer.invoke("desktop.window.minimize"),
    toggleMaximize: () => ipcRenderer.invoke("desktop.window.toggleMaximize"),
    state: () => ipcRenderer.invoke("desktop.window.state"),
  },
  update: {
    state: () => ipcRenderer.invoke("desktop.update.state"),
    check: () => ipcRenderer.invoke("desktop.update.check"),
    download: () => ipcRenderer.invoke("desktop.update.download"),
    install: () => ipcRenderer.invoke("desktop.update.install"),
    onChange: subscribe("desktop.update.changed"),
  },
  oauth: {
    open: (url) => ipcRenderer.invoke("desktop.oauth.open", url),
    cancel: (url) => ipcRenderer.invoke("desktop.oauth.cancel", url),
    onCallback: subscribePayload("desktop.oauth.callback"),
  },
  // Main starts the window with this argument where the OS hands rakazo:// links back to this app.
  ...(process.argv.includes("--rakazo-sso-browser")
    ? {
        sso: {
          prepare: () => ipcRenderer.invoke("desktop.sso.prepare"),
          open: (authorizationUrl, nonce) =>
            ipcRenderer.invoke("desktop.sso.open", authorizationUrl, nonce),
          cancel: (nonce) => ipcRenderer.invoke("desktop.sso.cancel", nonce),
          onCallback: subscribePayload("desktop.sso.callback"),
          onComplete: subscribePayload("desktop.sso.complete"),
        },
      }
    : {}),
  mcpBrowser: {
    clear: (serverId) => ipcRenderer.invoke("desktop.mcpBrowser.clear", serverId),
    ...(process.argv.includes("--rakazo-sso-browser")
      ? {
          open: (serverId, authorizationUrl, sessionId) =>
            ipcRenderer.invoke("desktop.mcpBrowser.open", serverId, authorizationUrl, sessionId),
          cancel: (sessionId) => ipcRenderer.invoke("desktop.mcpBrowser.cancel", sessionId),
        }
      : {}),
    onOAuthCallback: subscribePayload("desktop.mcpBrowser.callback"),
  },
});

// The bundled offline recovery page loads in the app window over file://; remote pages never see this bridge.
if (typeof window !== "undefined" && window.location?.protocol === "file:") {
  contextBridge.exposeInMainWorld("rakazoOffline", {
    platform: process.platform,
    state: () => ipcRenderer.invoke("desktop.offline.state"),
    retry: () => ipcRenderer.invoke("desktop.offline.retry"),
    changeServer: () => ipcRenderer.invoke("desktop.offline.changeServer"),
    onState: subscribePayload("desktop.offline.stateChanged"),
  });
}

// A mouse's side buttons step through history, as in a browser. Windows and Linux report them to
// the main process as app commands; macOS only hands them to the page.
if (process.platform === "darwin") {
  window.addEventListener("mouseup", (event) => {
    if (event.button === 3) history.back();
    if (event.button === 4) history.forward();
  });
}
