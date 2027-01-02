// @vitest-environment ctrl-dom

import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useComposerLayout } from "./use-composer-layout";

function Harness({ draft = "", placeholder }: { draft?: string; placeholder: string }) {
  const {
    textareaRef,
    attachButtonRef,
    placeholderMeasureRef,
    composerActionsRef,
    composerBarRef,
    composerFieldRef,
    expanded,
  } = useComposerLayout(draft, false, placeholder);
  return (
    <>
      <span ref={attachButtonRef} data-measure="attach" />
      <span ref={placeholderMeasureRef} data-measure="placeholder">
        {placeholder}
      </span>
      <div ref={composerActionsRef} data-measure="actions" />
      <div ref={composerFieldRef} data-measure="field" />
      <div ref={composerBarRef} data-measure="bar" data-expanded={expanded} />
      <div>
        <textarea ref={textareaRef} value={draft} readOnly />
      </div>
    </>
  );
}

function rect(left: number, width: number) {
  return {
    left,
    right: left + width,
    width,
    top: 0,
    bottom: 0,
    height: 0,
    x: left,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

describe("composer placeholder layout", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // Reduced motion, since this DOM cannot animate.
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.documentElement.style.fontSize = "";
    vi.unstubAllGlobals();
  });

  function render(placeholder: string, draft = "") {
    act(() => root.render(<Harness draft={draft} placeholder={placeholder} />));
  }

  function measure(name: string) {
    return container.querySelector<HTMLElement>(`[data-measure="${name}"]`)!;
  }

  function stubLayout(placeholderWidth: number, betweenControls: number) {
    measure("attach").getBoundingClientRect = () => rect(0, 32);
    measure("actions").getBoundingClientRect = () => rect(32 + betweenControls, 32);
    measure("placeholder").getBoundingClientRect = () => rect(0, placeholderWidth);
  }

  it("expands an empty composer when the placeholder does not fit beside the controls", () => {
    render("A long placeholder");
    stubLayout(200, 68);
    render("A long placeholder!");
    expect(measure("bar").dataset.expanded).toBe("true");
  });

  it("keeps the placeholder beside the controls when it fits", () => {
    render("A short placeholder");
    stubLayout(100, 200);
    render("A short placeholder!");
    expect(measure("bar").dataset.expanded).toBe("false");
  });

  it("collapses after an empty placeholder expansion once a short draft is typed", () => {
    render("A long placeholder");
    stubLayout(200, 68);
    render("A long placeholder!");
    expect(measure("bar").dataset.expanded).toBe("true");

    // The controls are now in the second row; the one-line field is still at
    // least its grid track minimum.
    measure("attach").getBoundingClientRect = () => rect(0, 32);
    measure("actions").getBoundingClientRect = () => rect(48, 32);
    const bar = measure("bar");
    bar.style.paddingLeft = "12px";
    bar.style.paddingRight = "10px";
    Object.defineProperty(bar, "clientWidth", { configurable: true, value: 342 });
    document.documentElement.style.fontSize = "16px";

    render("", "a");
    expect(measure("bar").dataset.expanded).toBe("false");
  });

  it("does not shrink before its animation starts, so the chat above does not move", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    render("Message");
    const composer = measure("bar").parentElement!;
    composer.getBoundingClientRect = () => ({ ...rect(0, 300), height: 167.25 });
    const textarea = composer.querySelector("textarea")!;
    const held: string[] = [];
    Object.defineProperty(textarea, "scrollHeight", {
      get: () => {
        held.push(composer.style.minHeight);
        return textarea.value.includes("\n") ? 92 : 28;
      },
    });
    const animate = vi.fn(() => {
      held.push(composer.style.minHeight);
      return { playState: "finished", cancel: () => undefined } as unknown as Animation;
    });
    measure("bar").animate = animate;
    measure("field").animate = animate;
    stubLayout(0, 300);

    render("Message", "one\ntwo\nthree");
    expect(measure("bar").dataset.expanded).toBe("true");
    render("Message", "one");
    expect(measure("bar").dataset.expanded).toBe("false");
    expect(animate).toHaveBeenCalledTimes(4);
    expect(new Set(held)).toEqual(new Set(["167.25px"]));
    expect(composer.style.minHeight).toBe("");
  });
});
