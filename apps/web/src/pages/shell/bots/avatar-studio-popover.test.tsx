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
    await click("Done");
    await click("Customize bot avatar");
    expect(maybeButton("Undo")).toBeUndefined();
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

  it("does not offer Undo from another bot if the identity changes while open", async () => {
    await render("#8B5CF6::shape_2", "organic", "shared", "bot-a");
    await click("Customize bot avatar");
    await click("Color #00C972");
    expect(maybeButton("Undo")).toBeDefined();

    await render("#8B5CF6::shape_2", "organic", "shared", "bot-b");
    expect(maybeButton("Undo")).toBeUndefined();
  });
});
