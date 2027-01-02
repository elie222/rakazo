// @vitest-environment ctrl-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { loadCollapsedSections } from "./collapsed-sections";
import { useCollapsedSections } from "./use-collapsed-sections";

it("keeps the share picker's folds when the underlying inbox changes another heading", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const work = "space-1:section:work";
  const home = "space-1:section:home";
  let inbox: ReturnType<typeof useCollapsedSections>;
  let picker: ReturnType<typeof useCollapsedSections>;
  function Screen({ sharing }: { sharing: boolean }) {
    inbox = useCollapsedSections("user-1");
    return sharing ? createElement(Picker) : null;
  }
  function Picker() {
    picker = useCollapsedSections("user-1");
    return null;
  }
  const showPicker = (sharing: boolean) =>
    act(async () => root.render(createElement(Screen, { sharing })));
  try {
    await showPicker(false);
    await showPicker(true);
    expect(picker!.loaded).toBe(true);
    act(() => picker.toggleCollapsed(work));
    await showPicker(false);
    act(() => inbox.toggleCollapsed(home));
    expect((await loadCollapsedSections())?.keys).toEqual(new Set([work, home]));
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
