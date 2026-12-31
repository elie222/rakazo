import { describe, expect, it } from "vitest";
import { resolveRemoteBrowserSidebarSurface } from "./remote-browser-provider.js";

describe("resolveRemoteBrowserSidebarSurface", () => {
  it("uses inline mode when the provider supports inline viewing with an HTTPS URL", () => {
    expect(
      resolveRemoteBrowserSidebarSurface({
        providerId: "remote-a",
        supportsInlineViewer: true,
        liveViewUrl: "https://viewer.example.com/session/1",
        providerOwned: true,
      }),
    ).toEqual({ mode: "inline", url: "https://viewer.example.com/session/1" });
  });

  it("uses external mode when inline viewing is unsupported", () => {
    expect(
      resolveRemoteBrowserSidebarSurface({
        providerId: "remote-b",
        supportsInlineViewer: false,
        liveViewUrl: "https://viewer.example.com/live",
        providerOwned: true,
      }),
    ).toEqual({ mode: "external", url: "https://viewer.example.com/live" });
  });

  it("returns none when the viewer URL is missing or non-HTTPS", () => {
    expect(
      resolveRemoteBrowserSidebarSurface({
        providerId: "remote-c",
        supportsInlineViewer: true,
        liveViewUrl: "http://viewer.example.com/live",
        providerOwned: true,
      }),
    ).toEqual({ mode: "none" });
    expect(
      resolveRemoteBrowserSidebarSurface({
        providerId: "remote-d",
        supportsInlineViewer: false,
        liveViewUrl: "javascript:alert(1)",
        providerOwned: false,
      }),
    ).toEqual({ mode: "none" });
    expect(
      resolveRemoteBrowserSidebarSurface({
        providerId: "remote-e",
        supportsInlineViewer: false,
        liveViewUrl: null,
        providerOwned: true,
      }),
    ).toEqual({ mode: "none" });
  });
});
