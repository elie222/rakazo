import type { MediaAccessPermissionRequest, Session, WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { shouldOpenInAppPopup } from "../windows/window-open.js";
import { installSessionPermissions } from "./session-permissions.js";

const appUrl = "https://app.example.test/chat";
const providerUrl = "https://provider.example.test/authorize";
type RequestHandler = NonNullable<Parameters<Session["setPermissionRequestHandler"]>[0]>;
type CheckHandler = NonNullable<Parameters<Session["setPermissionCheckHandler"]>[0]>;

function policyFixture(url = appUrl) {
  const setPermissionRequestHandler = vi.fn<Session["setPermissionRequestHandler"]>();
  const setPermissionCheckHandler = vi.fn<Session["setPermissionCheckHandler"]>();
  const session = {
    setPermissionRequestHandler,
    setPermissionCheckHandler,
  } as unknown as Session;
  const contents = {
    session,
    isDestroyed: vi.fn(() => false),
    getURL: vi.fn(() => url),
    focusedFrame: {
      url: "about:srcdoc",
      parent: { url: new URL("/html-viewer.html", url).href },
    },
  } as unknown as WebContents;
  let app: { webContents: WebContents; url: string } | null = { webContents: contents, url };
  const panel = { ...contents } as WebContents;
  let shown = false;
  installSessionPermissions(
    session,
    () => app,
    undefined,
    () => (shown ? { webContents: panel, url } : null),
  );
  const requestHandler = setPermissionRequestHandler.mock.calls[0]?.[0] as RequestHandler;
  const checkHandler = setPermissionCheckHandler.mock.calls[0]?.[0] as CheckHandler;
  return {
    contents,
    session,
    panel,
    showPanel: () => {
      shown = true;
    },
    setApp: (next: typeof app) => {
      app = next;
    },
    request(
      permission: Parameters<RequestHandler>[1] = "media",
      details: Partial<Parameters<RequestHandler>[3]> = {},
      sender = contents,
    ) {
      const callback = vi.fn();
      requestHandler(sender, permission, callback, {
        requestingUrl: url,
        isMainFrame: true,
        securityOrigin: new URL(url).origin,
        mediaTypes: ["audio"],
        ...details,
      });
      expect(callback).toHaveBeenCalledExactlyOnceWith(expect.any(Boolean));
      return callback.mock.calls[0]?.[0];
    },
    check(
      permission: Parameters<CheckHandler>[1] = "media",
      details: Partial<Parameters<CheckHandler>[3]> = {},
      sender: WebContents | null = contents,
      requestingOrigin = new URL(url).origin,
    ) {
      return checkHandler(sender, permission, requestingOrigin, {
        requestingUrl: url,
        isMainFrame: true,
        securityOrigin: new URL(url).origin,
        mediaType: "audio",
        ...details,
      });
    },
  };
}

describe("desktop session permissions", () => {
  it("lets only the shown Point and Ask panel use the microphone, and nothing else", () => {
    const policy = policyFixture();
    const { panel } = policy;
    expect(policy.request("media", {}, panel)).toBe(false);
    expect(policy.check("media", {}, panel)).toBe(false);
    policy.showPanel();
    expect(policy.request("media", {}, panel)).toBe(true);
    expect(policy.check("media", {}, panel)).toBe(true);
    expect(policy.request("media", { mediaTypes: ["audio", "video"] }, panel)).toBe(false);
    expect(policy.check("media", { mediaType: "video" }, panel)).toBe(false);
    expect(policy.request("media", { isMainFrame: false }, panel)).toBe(false);
    expect(policy.request("notifications", {}, panel)).toBe(false);
    expect(policy.check("clipboard-sanitized-write", {}, panel)).toBe(false);
    expect(policy.request("media")).toBe(true);
  });

  it.each([
    appUrl,
    "http://127.0.0.1:5173/chat",
    "http://localhost:5173/chat",
    "http://[::1]:5173/chat",
    "https://192.168.1.20:3100/chat",
  ])("preserves microphone, notifications and copy in the connected app at %s", (url) => {
    const policy = policyFixture(url);
    for (const permission of ["media", "notifications", "clipboard-sanitized-write"] as const) {
      expect(policy.request(permission)).toBe(true);
      expect(policy.check(permission)).toBe(true);
    }
  });

  it.each([
    "http://192.168.1.20:3100/chat",
    "http://10.0.0.20:3100/chat",
    "http://[fd00::20]:3100/chat",
    "http://server.local:3100/chat",
    "http://app.example.test/chat",
  ])("denies permissions to a connected app over non-loopback HTTP: %s", (url) => {
    const policy = policyFixture(url);
    for (const permission of ["media", "notifications", "clipboard-sanitized-write"] as const) {
      expect(policy.request(permission)).toBe(false);
      expect(policy.check(permission)).toBe(false);
    }
    expect(policy.check("notifications", { embeddingOrigin: url }, null)).toBe(false);
  });

  it.each(["rakazo-model-oauth", "rakazo-mcp-oauth"])(
    "allows %s navigation without granting permissions to its popup",
    (name) => {
      const policy = policyFixture();
      expect(shouldOpenInAppPopup(new URL(appUrl).origin, providerUrl, name)).toBe(true);
      const popup = { ...policy.contents, getURL: () => providerUrl } as WebContents;
      for (const permission of ["media", "notifications", "clipboard-sanitized-write"] as const) {
        expect(policy.request(permission, { requestingUrl: providerUrl }, popup)).toBe(false);
        expect(policy.check(permission, { requestingUrl: providerUrl }, popup)).toBe(false);
        // A same-origin callback or forged first-party URL does not turn a popup into the app.
        expect(policy.request(permission, {}, popup)).toBe(false);
        expect(policy.check(permission, {}, popup)).toBe(false);
      }
    },
  );

  it("denies both same-origin and third-party subframes", () => {
    const policy = policyFixture();
    for (const requestingUrl of [appUrl, providerUrl]) {
      expect(policy.request("media", { requestingUrl, isMainFrame: false })).toBe(false);
      expect(policy.check("media", { requestingUrl, isMainFrame: false })).toBe(false);
      expect(policy.check("media", { requestingUrl, isMainFrame: false }, null)).toBe(false);
    }
  });

  it.each([
    "https://app.example.test.attacker.test/chat",
    "https://app.example.test:444/chat",
    "http://app.example.test/chat",
    "https://app.example.test@attacker.test/chat",
    "blob:https://app.example.test/id",
    "data:text/html,example",
    "about:blank",
    "file:///example.html",
    "not a url",
    "null",
    "",
  ])("rejects untrusted or opaque requesting origins: %s", (url) => {
    const policy = policyFixture();
    expect(policy.request("media", { requestingUrl: url })).toBe(false);
    expect(policy.request("media", { securityOrigin: url })).toBe(false);
    expect(policy.check("media", {}, policy.contents, url)).toBe(false);
    expect(policy.check("media", { requestingUrl: url })).toBe(false);
    expect(policy.check("media", { securityOrigin: url })).toBe(false);
    expect(policy.check("media", { embeddingOrigin: url })).toBe(false);
  });

  it.each<MediaAccessPermissionRequest["mediaTypes"]>([
    undefined,
    [],
    ["video"],
    ["audio", "video"],
  ])("rejects camera and ambiguous media requests: %j", (mediaTypes) => {
    expect(policyFixture().request("media", { mediaTypes })).toBe(false);
  });

  it.each([undefined, "video", "unknown"] as const)("rejects media checks for %s", (mediaType) => {
    expect(policyFixture().check("media", { mediaType })).toBe(false);
  });

  it("fails closed when frame or media origin metadata is missing", () => {
    const policy = policyFixture();
    expect(policy.request("media", { securityOrigin: undefined })).toBe(false);
    expect(policy.request("media", { requestingUrl: undefined })).toBe(false);
    expect(policy.request("media", { isMainFrame: undefined })).toBe(false);
    expect(policy.check("media", { requestingUrl: undefined })).toBe(false);
    expect(policy.check("media", { isMainFrame: undefined })).toBe(false);
  });

  it.each([
    // The screen frame serves the bot computer's own page, so it must never read the host clipboard.
    ["the screen frame", new URL("/novnc/embed.html?path=x", appUrl).href, false],
    ["the embedded screen", new URL("/computer-screen/screen.html", appUrl).href, false],
    ["the main frame", appUrl, true],
    ["another app path", new URL("/chat/frame", appUrl).href, false],
    ["another origin", "https://provider.example.test/novnc/embed.html", false],
    ["an insecure origin", "http://app.example.test/novnc/embed.html", false],
  ])("denies clipboard reads from %s", (_name, requestingUrl, isMainFrame) => {
    const policy = policyFixture();
    expect(policy.request("clipboard-read", { requestingUrl, isMainFrame })).toBe(false);
    expect(policy.check("clipboard-read", { requestingUrl, isMainFrame })).toBe(false);
  });

  it.each([
    "clipboard-read",
    "display-capture",
    "geolocation",
    "fileSystem",
    "openExternal",
    "storage-access",
    "unknown",
  ] as const)("denies unused permission %s even in the app", (permission) => {
    const policy = policyFixture();
    expect(policy.request(permission)).toBe(false);
    // Electron's request/check permission unions differ; unknown strings must also fail closed.
    expect(policy.check(permission as Parameters<CheckHandler>[1])).toBe(false);
  });

  it("lets only the app main frame and a Page's frame request fullscreen", () => {
    const policy = policyFixture();
    expect(policy.request("fullscreen")).toBe(true);
    expect(policy.request("fullscreen", { requestingUrl: providerUrl })).toBe(false);
    expect(policy.request("fullscreen", { isMainFrame: false })).toBe(false);
    const pageFrame = { isMainFrame: false, requestingUrl: "about:srcdoc" };
    expect(policy.request("fullscreen", pageFrame)).toBe(true);
    expect(policy.request("pointerLock", pageFrame)).toBe(true);
    expect(policy.request("media", pageFrame)).toBe(false);
    expect(policy.request("pointerLock", { isMainFrame: false })).toBe(false);
    expect(policy.request("pointerLock")).toBe(false);
    const popup = { ...policy.contents, getURL: () => providerUrl } as WebContents;
    expect(policy.request("fullscreen", { requestingUrl: providerUrl }, popup)).toBe(false);
    expect(policy.request("pointerLock", pageFrame, popup)).toBe(false);
    const screen = { url: "about:srcdoc", parent: { url: new URL("/novnc/", appUrl).href } };
    Object.assign(policy.contents, { focusedFrame: screen });
    expect(policy.request("fullscreen", pageFrame)).toBe(false);
    expect(policy.request("pointerLock", pageFrame)).toBe(false);
  });

  it("handles origin-only notification checks without allowing other capabilities", () => {
    const policy = policyFixture();
    const details = {
      requestingUrl: undefined,
      isMainFrame: false,
      securityOrigin: undefined,
      embeddingOrigin: new URL(appUrl).origin,
    };
    expect(policy.check("notifications", details, null)).toBe(true);
    expect(policy.check("media", details, null)).toBe(false);
    expect(policy.check("clipboard-sanitized-write", details, null)).toBe(false);
    expect(policy.check("notifications", details, null, providerUrl)).toBe(false);
    expect(policy.check("notifications", { ...details, embeddingOrigin: providerUrl }, null)).toBe(
      false,
    );
    expect(policy.check("notifications", { ...details, embeddingOrigin: undefined }, null)).toBe(
      false,
    );
  });

  it("denies setup and storage probes before an app exists", () => {
    const policy = policyFixture();
    policy.setApp(null);
    expect(policy.request()).toBe(false);
    expect(policy.check()).toBe(false);
    expect(policy.check("notifications", { embeddingOrigin: appUrl }, null)).toBe(false);
  });

  it("revokes grants if the app is destroyed or navigates to another origin", () => {
    const policy = policyFixture();
    vi.mocked(policy.contents.getURL).mockReturnValue(providerUrl);
    expect(policy.request()).toBe(false);
    expect(policy.check()).toBe(false);
    vi.mocked(policy.contents.getURL).mockReturnValue(appUrl);
    vi.mocked(policy.contents.isDestroyed).mockReturnValue(true);
    expect(policy.request()).toBe(false);
    expect(policy.check()).toBe(false);
  });

  it.each(["data:text/html,example", "file:///example.html", "not a url"])(
    "does not trust an opaque or invalid configured target: %s",
    (url) => {
      const policy = policyFixture();
      policy.setApp({ webContents: policy.contents, url });
      vi.mocked(policy.contents.getURL).mockReturnValue(url);
      expect(policy.request()).toBe(false);
      expect(policy.check()).toBe(false);
    },
  );

  it("does not carry grants across server switches, even in the legacy default session", () => {
    const policy = policyFixture();
    const nextContents = { ...policy.contents, getURL: () => providerUrl } as WebContents;
    policy.setApp({ webContents: nextContents, url: providerUrl });
    expect(policy.request()).toBe(false);
    expect(policy.check()).toBe(false);
    expect(policy.check("notifications", { embeddingOrigin: appUrl }, null)).toBe(false);
    policy.setApp({ webContents: policy.contents, url: appUrl });
    expect(policy.request()).toBe(true);
    expect(policy.check()).toBe(true);
  });

  it("does not grant permissions through a different session partition", () => {
    const policy = policyFixture();
    const other = policyFixture();
    policy.setApp({ webContents: other.contents, url: appUrl });
    expect(policy.request("media", {}, other.contents)).toBe(false);
    expect(policy.check("media", {}, other.contents)).toBe(false);
    expect(policy.check("notifications", { embeddingOrigin: appUrl }, null)).toBe(false);
  });
});
