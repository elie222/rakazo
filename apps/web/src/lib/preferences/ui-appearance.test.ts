import { afterEach, describe, expect, it, vi } from "vitest";
import { applyResolvedAppearance, applyUiAppearance, readSystemAppearance } from "./ui-appearance";

describe("ui-appearance", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("treats matching light media as light", () => {
    expect(readSystemAppearance({ matches: true })).toBe("light");
    expect(readSystemAppearance({ matches: false })).toBe("dark");
  });

  it("writes data-theme, data-ui-theme, and color-scheme on the root", () => {
    const root = {
      dataset: {} as DOMStringMap,
      style: { colorScheme: "" },
    };
    applyResolvedAppearance("light", root as unknown as HTMLElement, "paper");
    expect(root.dataset.theme).toBe("light");
    expect(root.dataset.uiTheme).toBe("paper");
    expect(root.style.colorScheme).toBe("light");

    applyResolvedAppearance("dark", root as unknown as HTMLElement, "default");
    expect(root.dataset.theme).toBe("dark");
    expect(root.dataset.uiTheme).toBeUndefined();
  });

  it("forwards the appearance preference to desktop when running inside the desktop shell", () => {
    const set = vi.fn(async () => undefined);
    vi.stubGlobal("window", { rakazoDesktop: { appearance: { set } } });
    applyUiAppearance("dark", "light");
    expect(set).toHaveBeenCalledWith("dark");
  });
});
