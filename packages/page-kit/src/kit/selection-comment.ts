import type { PageSectionAnchor } from "@rakazo/contracts";
import { selectionPlacement } from "@rakazo/core/page-review";

export function installSelectionComment(
  host: HTMLElement,
  label: string,
  targets: Map<Element, PageSectionAnchor>,
) {
  const button = document.createElement("button");
  button.type = "button";
  button.dataset.variant = "primary";
  button.className = "rk-button rk-selection-comment";
  button.textContent = label;
  button.hidden = true;
  document.body.append(button);
  const styles = getComputedStyle(document.documentElement);
  const topInset = Number.parseFloat(styles.getPropertyValue("--rk-top-inset")) || 0;
  const bottomInset = Number.parseFloat(styles.getPropertyValue("--rk-bottom-inset")) || 0;
  let dragging = false;
  function selectedRange() {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    if (!host.contains(range.commonAncestorContainer)) return;
    const start = range.startContainer;
    if (
      (start instanceof Element ? start : start.parentElement)?.closest(
        "input,textarea,[contenteditable]",
      )
    )
      return;
    return range;
  }
  function update() {
    const rect = dragging ? undefined : selectedRange()?.getBoundingClientRect();
    button.hidden =
      !rect ||
      rect.bottom <= topInset ||
      rect.top >= window.innerHeight - bottomInset ||
      !rect.width;
    if (button.hidden || !rect) return;
    const { left, top, above } = selectionPlacement(
      {
        top: rect.top - topInset,
        bottom: rect.bottom - topInset,
        left: rect.left,
        width: rect.width,
      },
      button.offsetWidth,
      button.offsetHeight,
      window.innerWidth,
    );
    button.style.left = `${left - button.offsetWidth / 2}px`;
    button.style.top = `${Math.max(topInset + 8, Math.min(topInset + (above ? top - button.offsetHeight : top), window.innerHeight - bottomInset - button.offsetHeight - 8))}px`;
  }
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", () => {
    const range = selectedRange();
    if (!range) return;
    const selected = window.getSelection()!.toString().trim();
    if (!selected) return;
    const text = selected.length > 1000 ? `${selected.slice(0, 999).trimEnd()}…` : selected;
    let anchor: PageSectionAnchor | undefined;
    for (const [heading, target] of targets) {
      const section = heading.closest("section");
      if (section && !section.contains(range.startContainer)) continue;
      if (
        heading.contains(range.startContainer) ||
        heading.compareDocumentPosition(range.startContainer) & Node.DOCUMENT_POSITION_FOLLOWING
      )
        anchor = target;
    }
    window.parent.postMessage(
      { type: "rakazo-page:comment", text, ...(anchor ?? { section: text.slice(0, 200) }) },
      "*",
    );
    window.getSelection()?.removeAllRanges();
    button.hidden = true;
  });
  document.addEventListener("mousedown", (event) => {
    if (event.target !== button) {
      dragging = true;
      button.hidden = true;
    }
  });
  function release() {
    dragging = false;
    update();
  }
  document.addEventListener("mouseup", release);
  window.addEventListener("blur", release);
  document.addEventListener("selectionchange", update);
  window.addEventListener("scroll", update, true);
  window.addEventListener("resize", update);
}
