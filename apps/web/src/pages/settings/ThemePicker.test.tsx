// @vitest-environment ctrl-dom
import { UI_THEME_IDS } from "@rakazo/ui-tokens";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { uiThemePreference } from "../../lib/preferences/ui-appearance";
import { ThemePicker } from "./ThemePicker";

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  uiThemePreference.set("default");
  localStorage.clear();
});

it("renders all presets and applies the selected theme to the document", async () => {
  await act(async () => root.render(<ThemePicker />));

  for (const id of UI_THEME_IDS) {
    expect(container.querySelector(`[data-testid="ui-theme-${id}"]`)).not.toBeNull();
  }

  const nord = container.querySelector<HTMLButtonElement>('[data-testid="ui-theme-nord"]');
  await act(async () => nord?.click());
  expect(uiThemePreference.get()).toBe("nord");
  expect(document.documentElement.dataset.uiTheme).toBe("nord");

  const def = container.querySelector<HTMLButtonElement>('[data-testid="ui-theme-default"]');
  await act(async () => def?.click());
  expect(uiThemePreference.get()).toBe("default");
  expect(document.documentElement.dataset.uiTheme).toBeUndefined();
});
