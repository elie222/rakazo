// @vitest-environment jsdom

import type { BotAvatarSet } from "@rakazo/contracts";
import { DEFAULT_BOT_AVATAR_COLOR } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
}));

import { AvatarStudioPopover } from "./avatar-studio-popover";

let container: HTMLDivElement;
let root: Root;
const changed = vi.fn<(value: string, avatarSet?: BotAvatarSet) => void>();

function Harness({
  value: initial,
  avatarSet: initialSet,
  identity = "sample-bot",
}: {
  value: string;
  avatarSet?: BotAvatarSet;
  identity?: string;
}) {
  const [value, setValue] = useState(initial);
  const [avatarSet, setAvatarSet] = useState(initialSet);
  return (
    <AvatarStudioPopover
      value={value}
      identity={identity}
      avatarSet={avatarSet}
      onChange={(next, nextSet) => {
        changed(next, nextSet);
        setValue(next);
        if (nextSet !== undefined) setAvatarSet(nextSet);
      }}
    />
  );
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as typeof window.matchMedia;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  changed.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
function maybeButton(name: string) {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) => node.getAttribute("aria-label") === name || node.textContent === name,
  );
}
function button(name: string) {
  const found = maybeButton(name);
  if (!found) throw new Error(`Missing button ${name}`);
  return found;
}
async function click(name: string) {
  await act(async () => button(name).click());
}
async function render(
  value: string,
  avatarSet?: BotAvatarSet,
  key = "initial",
  identity = "sample-bot",
) {
  await act(async () =>
    root.render(<Harness key={key} value={value} avatarSet={avatarSet} identity={identity} />),
  );
}

describe("selectable bot icon sets", () => {
  it("keeps a legacy appearance on open, saves a Rakazo switch, and restores the saved set on reload", async () => {
    await render("#10B981");
    await click("Customize bot avatar");
    expect(button("Original").getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector(".rakazo-organic-avatar")).not.toBeNull();
    expect(changed).not.toHaveBeenCalled();
    await click("Rakazo");
    expect(changed).toHaveBeenLastCalledWith("#10B981", "rakazo");
    expect(document.querySelector(".rakazo-logo-avatar")).not.toBeNull();
    await render("#10B981", "rakazo", "reload");
    await click("Customize bot avatar");
    expect(button("Rakazo").getAttribute("aria-selected")).toBe("true");
    await click("Original");
    expect(changed).toHaveBeenLastCalledWith("#10B981", "organic");
    expect(document.querySelector(".rakazo-organic-avatar")).not.toBeNull();
    expect(button("wedge")).toBeDefined();
  });

  it("leaves a photo intact until the user explicitly selects another set", async () => {
    const photo = "data:image/png;base64,abc";
    await render(photo);
    expect(document.querySelector(`img[src="${photo}"]`)).not.toBeNull();
    await click("Customize bot avatar");
    expect(changed).not.toHaveBeenCalled();
    expect(document.querySelector(`img[src="${photo}"]`)).not.toBeNull();
    await click("Rakazo");
    expect(changed).toHaveBeenLastCalledWith(DEFAULT_BOT_AVATAR_COLOR, "rakazo");
    expect(document.querySelector(`img[src="${photo}"]`)).toBeNull();
  });

  it("keeps explicit original shapes and their chosen set while changing colour", async () => {
    await render("#8B5CF6::shape_2", "organic");
    await click("Customize bot avatar");
    expect(changed).not.toHaveBeenCalled();
    await click("Color #00C972");
    expect(changed).toHaveBeenLastCalledWith("#00C972::shape_2", undefined);
    expect(button("Original").getAttribute("aria-selected")).toBe("true");
    await click("Rakazo");
    expect(changed).toHaveBeenLastCalledWith("#00C972", "rakazo");
  });
});

describe("live edit undo and default reset", () => {
  it("offers Undo after live edits, restores both look and icon set, and resets the baseline on reopen", async () => {
    await render("#8B5CF6::shape_2", "organic");
    await click("Customize bot avatar");
    expect(maybeButton("Undo")).toBeUndefined();
    expect(button("Use default").disabled).toBe(false);

    await click("Color #00C972");
    expect(maybeButton("Undo")).toBeDefined();
    await click("Rakazo");
    expect(changed).toHaveBeenLastCalledWith("#00C972", "rakazo");

    await click("Undo");
    expect(changed).toHaveBeenLastCalledWith("#8B5CF6::shape_2", "organic");
    expect(maybeButton("Undo")).toBeUndefined();

    // Closing and reopening starts a fresh undo baseline from the saved look.
    await click("Color #00C972");
    expect(maybeButton("Undo")).toBeDefined();
    await click("Close");
    await click("Customize bot avatar");
    expect(maybeButton("Undo")).toBeUndefined();
  });

  it("keeps the studio open after uploading a photo so Undo can restore the prior look", async () => {
    const uploadedDataUrl = "data:image/webp;base64,uploaded";
    const originalFileReader = globalThis.FileReader;
    const originalImage = globalThis.Image;
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      beginPath: vi.fn(),
      arc: vi.fn(),
      clip: vi.fn(),
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const toDataUrlSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "toDataURL")
      .mockReturnValue(uploadedDataUrl);
    class FakeFileReader {
      onload: ((event: ProgressEvent<FileReader>) => void) | null = null;
      readAsDataURL() {
        this.onload?.({
          target: { result: "data:image/png;base64,raw" },
        } as unknown as ProgressEvent<FileReader>);
      }
    }
    class FakeImage {
      width = 128;
      height = 128;
      onload: (() => void) | null = null;
      set src(_value: string) {
        this.onload?.();
      }
    }
    vi.stubGlobal("FileReader", FakeFileReader);
    vi.stubGlobal("Image", FakeImage);
    try {
      await render("#8B5CF6::shape_2", "organic");
      await click("Customize bot avatar");
      await act(async () => {
        const uploadTab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
          (node) => node.textContent === "Upload",
        );
        uploadTab?.click();
      });
      const input = document.querySelector<HTMLInputElement>('input[type="file"]');
      expect(input).not.toBeNull();
      const file = new File([new Uint8Array([1, 2, 3])], "portrait.png", { type: "image/png" });
      await act(async () => {
        Object.defineProperty(input!, "files", { value: [file], configurable: true });
        input!.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(changed).toHaveBeenLastCalledWith(uploadedDataUrl, undefined);
      expect(document.querySelector('[data-testid="avatar-studio"]')).not.toBeNull();
      expect(maybeButton("Undo")).toBeDefined();

      await click("Undo");
      expect(changed).toHaveBeenLastCalledWith("#8B5CF6::shape_2", undefined);
      expect(maybeButton("Undo")).toBeUndefined();
    } finally {
      vi.stubGlobal("FileReader", originalFileReader);
      vi.stubGlobal("Image", originalImage);
      getContextSpy.mockRestore();
      toDataUrlSpy.mockRestore();
    }
  });

  it("lets Undo recover a custom photo after clicking Use default, and disables Use default when already default", async () => {
    const photo = "data:image/png;base64,abc";
    await render(photo, "organic");
    await click("Customize bot avatar");
    expect(button("Use default").disabled).toBe(false);

    await click("Use default");
    expect(changed).toHaveBeenLastCalledWith(DEFAULT_BOT_AVATAR_COLOR, undefined);
    expect(button("Use default").disabled).toBe(true);
    expect(maybeButton("Undo")).toBeDefined();

    await click("Undo");
    expect(changed).toHaveBeenLastCalledWith(photo, undefined);
    expect(button("Use default").disabled).toBe(false);
    expect(maybeButton("Undo")).toBeUndefined();
  });

  it("restores a roster avatar-file photo using fetched data-image bytes instead of the display URL", async () => {
    const avatarUrl = "/api/v1/bot-avatars/space-1/bot-1/0123456789abcdef0123456789abcdef";
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" });
    const fetchMock = vi.fn(
      async () =>
        ({
          ok: true,
          blob: async () => blob,
        }) as Response,
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      await render(avatarUrl, "organic");
      await click("Customize bot avatar");
      await vi.waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith(
          avatarUrl,
          expect.objectContaining({ credentials: "same-origin" }),
        ),
      );

      await click("Color #00C972");
      await vi.waitFor(() => expect(maybeButton("Undo")).toBeDefined());

      await click("Undo");
      const [restoredValue, restoredSet] = changed.mock.lastCall ?? [];
      expect(restoredValue).toMatch(/^data:image\/webp;base64,[A-Za-z0-9+/]+={0,2}$/);
      expect(restoredSet).toBeUndefined();
      expect(maybeButton("Undo")).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    }
  });

  it("hides Undo when an existing roster avatar-file photo cannot be loaded", async () => {
    const avatarUrl = "/api/v1/bot-avatars/space-1/bot-1/0123456789abcdef0123456789abcdef";
    const fetchMock = vi.fn(async () => ({ ok: false }) as Response);
    vi.stubGlobal("fetch", fetchMock);
    try {
      await render(avatarUrl, "organic");
      await click("Customize bot avatar");
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());

      await click("Color #00C972");
      expect(maybeButton("Undo")).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    }
  });

  it("does not offer Undo from another bot if the identity changes while open", async () => {
    await render("#8B5CF6::shape_2", "organic", "shared", "bot-a");
    await click("Customize bot avatar");
    await click("Color #00C972");
    expect(maybeButton("Undo")).toBeDefined();

    await render("#8B5CF6::shape_2", "organic", "shared", "bot-b");
    expect(maybeButton("Undo")).toBeUndefined();
  });
});
