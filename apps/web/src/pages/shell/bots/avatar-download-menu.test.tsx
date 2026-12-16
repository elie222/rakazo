// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { downloadAvatarFromElement } from "./avatar-download-menu";

describe("downloadAvatarFromElement", () => {
  it("downloads a raster image avatar with its MIME extension and bot slug", () => {
    const clicked: Array<{ href: string; download: string }> = [];
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      const el = origCreate(tag);
      if (tag === "a") {
        vi.spyOn(el as HTMLAnchorElement, "click").mockImplementation(() => {
          clicked.push({
            href: (el as HTMLAnchorElement).href,
            download: (el as HTMLAnchorElement).download,
          });
        });
      }
      return el;
    });

    const root = document.createElement("div");
    const img = document.createElement("img");
    img.src = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
    root.append(img);

    expect(downloadAvatarFromElement(root, "Fox Bot!")).toBe(true);
    expect(clicked).toEqual([
      {
        href: img.src,
        download: "fox-bot-avatar.webp",
      },
    ]);

    vi.restoreAllMocks();
  });

  it("returns false when no avatar image or svg is present", () => {
    const root = document.createElement("div");
    expect(downloadAvatarFromElement(root, "Empty")).toBe(false);
    expect(downloadAvatarFromElement(null, "Empty")).toBe(false);
  });
});
