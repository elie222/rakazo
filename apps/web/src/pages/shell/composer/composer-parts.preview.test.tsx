// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PendingAttachmentChips } from "./composer-parts";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  i18n.load("en", {});
  i18n.activate("en");
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function render() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <I18nProvider i18n={i18n}>
        <PendingAttachmentChips
          attachments={[
            {
              id: "a",
              threadKey: "bot:1",
              file: new File(["x"], "shot.png", { type: "image/png" }),
              previewUrl: "blob:shot",
            },
          ]}
          onRemove={() => {}}
        />
      </I18nProvider>,
    );
  });
}

describe("PendingAttachmentChips image preview", () => {
  it("opens the image full size on click and closes on Escape", async () => {
    render();
    const open = document.querySelector<HTMLButtonElement>('[aria-label="Preview shot.png"]');
    expect(open).not.toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => open?.click());
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.querySelector("img")?.getAttribute("src")).toBe("blob:shot");
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
