import { HTML_VIEWER_PATH } from "@rakazo/contracts/content-security-policy";
import { secureHttpOrigin as httpOrigin } from "@rakazo/contracts/network-host";
import type { Session, WebContents } from "electron";

type AppPermissionTarget = {
  webContents: WebContents;
  url: string;
};

/** Install before loading any content, including setup, storage probes and OAuth popups. */
export function installSessionPermissions(
  targetSession: Session,
  getApp: () => AppPermissionTarget | null,
  notificationTarget?: (origin: string) => AppPermissionTarget | null,
  microphoneTarget?: () => AppPermissionTarget | null,
) {
  function currentApp(permission: string, requestUrl: string, contents: WebContents | null) {
    const panel = permission === "media" ? microphoneTarget?.() : null;
    const app =
      (permission === "notifications" ? notificationTarget?.(requestUrl) : null) ??
      (panel && panel.webContents === contents ? panel : getApp());
    if (!app || app.webContents.isDestroyed() || app.webContents.session !== targetSession) {
      return null;
    }
    const origin = httpOrigin(app.url);
    if (origin === null || httpOrigin(app.webContents.getURL()) !== origin) return null;
    return { ...app, origin };
  }

  targetSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const app = currentApp(permission, details.requestingUrl, contents);
    // A computer screen can hold srcdoc frames too, so the focused one must be the Page viewer's.
    const pageScreen =
      (permission === "fullscreen" || permission === "pointerLock") &&
      details.requestingUrl === "about:srcdoc" &&
      contents.focusedFrame?.url === "about:srcdoc" &&
      contents.focusedFrame.parent?.url === `${app?.origin}${HTML_VIEWER_PATH}`;
    if (
      !app ||
      contents !== app.webContents ||
      (!pageScreen && (!details.isMainFrame || httpOrigin(details.requestingUrl) !== app.origin))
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
    // Fullscreen is only requested here; the check handler never sees it.
    callback(
      permission === "notifications" ||
        permission === "clipboard-sanitized-write" ||
        permission === "fullscreen" ||
        pageScreen,
    );
  });

  targetSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    const app = currentApp(permission, requestingOrigin, contents);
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
