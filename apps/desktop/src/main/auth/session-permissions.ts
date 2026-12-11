import { secureHttpOrigin as httpOrigin } from "@rakazo/contracts/network-host";
import type { DesktopCapturer, Session, WebContents } from "electron";
import { desktopCapturer } from "electron";

type AppPermissionTarget = {
  webContents: WebContents;
  url: string;
};

export type DisplayCapture = {
  platform: string;
  getSources: DesktopCapturer["getSources"];
};

const defaultDisplayCapture: DisplayCapture = {
  platform: process.platform,
  getSources: (options) => desktopCapturer.getSources(options),
};

/** Install before loading any content, including setup, storage probes and OAuth popups. */
export function installSessionPermissions(
  targetSession: Session,
  getApp: () => AppPermissionTarget | null,
  capture: DisplayCapture = defaultDisplayCapture,
) {
  function currentApp() {
    const app = getApp();
    if (!app || app.webContents.isDestroyed() || app.webContents.session !== targetSession) {
      return null;
    }
    const origin = httpOrigin(app.url);
    if (origin === null || httpOrigin(app.webContents.getURL()) !== origin) return null;
    return { ...app, origin };
  }

  // Loopback display audio capture for meeting/call recording with no tab picker (macOS & Windows).
  // The renderer may await microphone permission first, so do not require user activation here.
  targetSession.setDisplayMediaRequestHandler((request, callback) => {
    const app = currentApp();
    if (
      !capture ||
      (capture.platform !== "darwin" && capture.platform !== "win32") ||
      !app ||
      request.frame === null ||
      request.frame !== app.webContents.mainFrame ||
      httpOrigin(request.securityOrigin) !== app.origin ||
      !request.audioRequested
    ) {
      callback({});
      return;
    }
    capture
      .getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } })
      // No source means Screen & System Audio Recording is not allowed for Rakazo.
      .then(([source]) => callback(source ? { video: source, audio: "loopback" } : {}))
      .catch(() => callback({}));
  });

  targetSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const app = currentApp();
    if (
      !app ||
      contents !== app.webContents ||
      !details.isMainFrame ||
      httpOrigin(details.requestingUrl) !== app.origin
    ) {
      callback(false);
      return;
    }

    if (permission === "media") {
      // Dictation needs only the microphone. OS consent still applies after this grant.
      callback(
        "securityOrigin" in details &&
          httpOrigin(details.securityOrigin) === app.origin &&
          "mediaTypes" in details &&
          (details.mediaTypes?.length ?? 0) > 0 &&
          details.mediaTypes?.every((type) => type === "audio") === true,
      );
      return;
    }
    callback(permission === "notifications" || permission === "clipboard-sanitized-write");
  });

  targetSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    const app = currentApp();
    if (!app || httpOrigin(requestingOrigin) !== app.origin) return false;
    if (
      (details.embeddingOrigin !== undefined &&
        httpOrigin(details.embeddingOrigin) !== app.origin) ||
      (details.securityOrigin !== undefined && httpOrigin(details.securityOrigin) !== app.origin)
    ) {
      return false;
    }

    // Electron can check notifications without a WebContents. Require both origins;
    // never extend this origin-only exception to capture, clipboard or other permissions.
    if (contents === null) {
      return permission === "notifications" && httpOrigin(details.embeddingOrigin) === app.origin;
    }
    if (
      contents !== app.webContents ||
      !details.isMainFrame ||
      httpOrigin(details.requestingUrl) !== app.origin
    ) {
      return false;
    }

    if (permission === "media") return details.mediaType === "audio";
    return permission === "notifications" || permission === "clipboard-sanitized-write";
  });
}
