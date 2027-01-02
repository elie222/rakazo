// @vitest-environment ctrl-dom

import type { BotAvatarSet } from "@rakazo/contracts";
import { DEFAULT_BOT_AVATAR_COLOR } from "@rakazo/ui-web";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AvatarStudioPopover, BotLookPicker } from "./avatar-studio-popover";

let container: HTMLDivElement;
let root: Root;
const changed = vi.fn<(value: string, avatarSet?: BotAvatarSet) => void>();

function Harness({
  value: initial,
  avatarSet: initialSet,
}: {
  value: string;
  avatarSet?: BotAvatarSet;
}) {
  const [value, setValue] = useState(initial);
  const [avatarSet, setAvatarSet] = useState(initialSet);
  return (
    <AvatarStudioPopover
      value={value}
      identity="sample-bot"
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
function button(name: string) {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) => node.getAttribute("aria-label") === name || node.textContent === name,
  );
  if (!found) throw new Error(`Missing button ${name}`);
  return found;
}
async function click(name: string) {
  await act(async () => button(name).click());
}
async function render(value: string, avatarSet?: BotAvatarSet, key = "initial") {
  await act(async () => root.render(<Harness key={key} value={value} avatarSet={avatarSet} />));
}

describe("selectable bot icon sets", () => {
  it("keeps a legacy appearance on open, saves a Minimal switch, and restores the saved set on reload", async () => {
    await render("#10B981");
    await click("Customize bot avatar");
    expect(button("Icon set Original").textContent).toContain("Original");
    expect(document.querySelector(".rakazo-organic-avatar")).not.toBeNull();
    expect(changed).not.toHaveBeenCalled();
    await click("Icon set Original");
    await click("Minimal");
    expect(changed).not.toHaveBeenCalled();
    expect(document.querySelector(".rakazo-logo-avatar")).not.toBeNull();
    await click("Save");
    expect(changed).toHaveBeenLastCalledWith("#10B981", "rakazo");
    await render("#10B981", "rakazo", "reload");
    await click("Customize bot avatar");
    expect(button("Icon set Minimal").textContent).toContain("Minimal");
    await click("Icon set Minimal");
    await click("Original");
    expect(document.querySelector(".rakazo-organic-avatar")).not.toBeNull();
    expect(button("wedge")).toBeDefined();
    await click("Save");
    expect(changed).toHaveBeenLastCalledWith("#10B981", "organic");
  });

  it.each(["Bot", "Upload"])("opens generation from %s without saving a preset", async (tab) => {
    const generate = vi.fn();
    await act(async () =>
      root.render(
        <AvatarStudioPopover
          value="#FF781C"
          avatarSet="graphic"
          onChange={changed}
          onGenerate={generate}
        />,
      ),
    );
    await click("Customize bot avatar");
    if (tab === "Bot") {
      await click("Icon set Graphic");
      await click("Custom");
    } else {
      await click("Upload");
      await click("Generate");
    }
    expect(generate).toHaveBeenCalledOnce();
    expect(changed).not.toHaveBeenCalled();
  });

  it("leaves a photo intact until the user explicitly selects another set", async () => {
    const photo = "data:image/png;base64,abc";
    await render(photo);
    expect(document.querySelector(`img[src="${photo}"]`)).not.toBeNull();
    await click("Customize bot avatar");
    expect(changed).not.toHaveBeenCalled();
    expect(document.querySelector(`img[src="${photo}"]`)).not.toBeNull();
    await click("Icon set Original");
    await click("Minimal");
    expect(changed).not.toHaveBeenCalled();
    await click("Save");
    expect(changed).toHaveBeenLastCalledWith(DEFAULT_BOT_AVATAR_COLOR, "rakazo");
    expect(document.querySelector(`img[src="${photo}"]`)).toBeNull();
  });

  it("leaves plain defaults unpinned when clicked again and keeps accessories auto-expanded on edit", async () => {
    await render("#FF781C", "graphic");
    await click("Customize bot avatar");
    expect(button("No headwear").getAttribute("aria-pressed")).toBe("true");
    expect(button("No accessory").getAttribute("aria-pressed")).toBe("true");
    const choices = document.querySelectorAll<HTMLButtonElement>(
      'button[aria-pressed="true"]:has(img)',
    );
    expect(choices).toHaveLength(2);
    for (const choice of choices) await act(async () => choice.click());
    await click("Save");
    expect(changed).not.toHaveBeenCalled();
    await click("Customize bot avatar");
    const alternative = document.querySelector<HTMLButtonElement>(
      'button[aria-pressed="false"]:has(img)',
    );
    await act(async () => alternative!.click());
    expect(changed).not.toHaveBeenCalled();
    await click("Save");
    expect(changed).toHaveBeenCalledOnce();
  });

  it("collapses accessories on creation until expanded, with none selected by default", async () => {
    await act(async () =>
      root.render(
        <BotLookPicker
          value="#FF781C"
          identity="new-bot"
          organicIdentities={["preview-1"]}
          avatarSet="matte"
          onChange={(next) => changed(next)}
        />,
      ),
    );
    const toggle = button("Accessories");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await click("Accessories");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(button("No headwear").getAttribute("aria-pressed")).toBe("true");
    expect(button("No accessory").getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps accessories when reselecting the bot's own shape", async () => {
    await render("#FF781C::wear_coffee.wizard.pilot", "organic");
    await click("Customize bot avatar");
    await click("Own shape");
    expect(changed).not.toHaveBeenCalled();
  });

  it("keeps explicit original shapes and their chosen set while changing colour", async () => {
    await render("#8B5CF6::shape_2", "organic");
    await click("Customize bot avatar");
    expect(changed).not.toHaveBeenCalled();
    await click("Emerald");
    expect(changed).not.toHaveBeenCalled();
    expect(button("Icon set Original").textContent).toContain("Original");
    await click("Save");
    expect(changed).toHaveBeenLastCalledWith("#00C972::shape_2", undefined);
    await click("Customize bot avatar");
    await click("Icon set Original");
    await click("Minimal");
    await click("Save");
    expect(changed).toHaveBeenLastCalledWith("#00C972", "rakazo");
  });

  it("discards draft edits on close without touching a saved photo, and names the default action plainly", async () => {
    const savedPhoto = `/api/v1/bot-avatars/space-1/sample-bot/${"a".repeat(32)}`;
    await render(savedPhoto, "organic");
    await click("Customize bot avatar");
    expect(document.body.textContent).toContain("Use default");
    await click("Use default");
    await click("Emerald");
    expect(changed).not.toHaveBeenCalled();
    await click("Close");
    expect(changed).not.toHaveBeenCalled();
    expect(document.querySelector(`img[src="${savedPhoto}"]`)).not.toBeNull();
  });

  it("says when a picture cannot be opened, until the person moves on or tries again", async () => {
    await render("emerald");
    await click("Customize bot avatar");
    const tab = (name: string) =>
      act(async () =>
        [...document.querySelectorAll<HTMLElement>('[role="tab"]')]
          .find((node) => node.textContent === name)!
          .click(),
      );
    const choose = () =>
      act(async () => {
        const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
        const files = [new File(["text"], "notes.txt", { type: "text/plain" })];
        Object.defineProperty(input, "files", { configurable: true, value: files });
        input.dispatchEvent(new Event("change", { bubbles: true }));
      });
    const message = () => document.querySelector('[role="alert"]')?.textContent;

    await tab("Upload");
    await choose();
    expect(message()).toBe("Could not open image");
    await click("Use default");
    expect(message()).toBeUndefined();
    await choose();
    await tab("Bot");
    await tab("Upload");
    expect(message()).toBeUndefined();
  });
});
