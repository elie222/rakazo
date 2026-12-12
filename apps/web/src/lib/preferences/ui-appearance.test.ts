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

  it("writes data-theme and color-scheme on the root", () => {
    const root = {
      dataset: {} as DOMStringMap,
      style: { colorScheme: "" },
    };
    applyResolvedAppearance("light", root as unknown as HTMLElement);
    expect(root.dataset.theme).toBe("light");
    expect(root.style.colorScheme).toBe("light");
  });

  it("forwards the appearance preference to desktop when running inside the desktop shell", () => {
    const set = vi.fn(async () => undefined);
    vi.stubGlobal("window", { rakazoDesktop: { appearance: { set } } });
    applyUiAppearance("dark", "light");
    expect(set).toHaveBeenCalledWith("dark");
  });
});
