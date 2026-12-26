// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { hidesSidebarForPortraitComposer, isComposerField } from "./use-portrait-composer-sidebar";

describe("portrait composer sidebar", () => {
  it("hides the persistent sidebar only while the composer is focused in portrait", () => {
    expect(
      hidesSidebarForPortraitComposer({
        persistentSidebar: true,
        portrait: true,
        composerFocused: true,
      }),
    ).toBe(true);
    expect(
      hidesSidebarForPortraitComposer({
        persistentSidebar: true,
        portrait: false,
        composerFocused: true,
      }),
    ).toBe(false);
    expect(
      hidesSidebarForPortraitComposer({
        persistentSidebar: true,
        portrait: true,
        composerFocused: false,
      }),
    ).toBe(false);
    expect(
      hidesSidebarForPortraitComposer({
        persistentSidebar: false,
        portrait: true,
        composerFocused: true,
      }),
    ).toBe(false);
    expect(
      hidesSidebarForPortraitComposer({
        persistentSidebar: true,
        portrait: true,
        composerFocused: false,
        chatOpen: true,
      }),
    ).toBe(true);
    expect(
      hidesSidebarForPortraitComposer({
        persistentSidebar: true,
        portrait: false,
        composerFocused: false,
        chatOpen: true,
      }),
    ).toBe(false);
  });

  it("recognizes the chat composer field", () => {
    const composer = document.createElement("textarea");
    composer.name = "chat-message";
    expect(isComposerField(composer)).toBe(true);
    const other = document.createElement("textarea");
    other.name = "sidebar-search";
    expect(isComposerField(other)).toBe(false);
    expect(isComposerField(document.createElement("input"))).toBe(false);
  });
});
