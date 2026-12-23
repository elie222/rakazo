import type { ClipboardEvent } from "react";

const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DIV",
  "DL",
  "DT",
  "FIGCAPTION",
  "FIGURE",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "LI",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "TABLE",
  "TR",
  "UL",
]);

function closestElement(node: Node | null, selector: string): Element | null {
  if (!node) return null;
  const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
  return el ? el.closest(selector) : null;
}

function selectionTouchesMath(range: Range): boolean {
  if (
    closestElement(range.startContainer, "[data-math-source]") ||
    closestElement(range.endContainer, "[data-math-source]")
  ) {
    return true;
  }
  const root =
    range.commonAncestorContainer.nodeType === 1
      ? (range.commonAncestorContainer as Element)
      : range.commonAncestorContainer.parentElement;
  if (!root) return false;
  for (const el of root.querySelectorAll("[data-math-source]")) {
    if (typeof range.intersectsNode === "function" ? range.intersectsNode(el) : true) {
      return true;
    }
  }
  return false;
}

function serializeNode(node: Node): string {
  if (node.nodeType === 3) return node.nodeValue ?? "";
  if (node.nodeType !== 1 && node.nodeType !== 11) return "";

  if (node.nodeType === 1) {
    const el = node as Element;
    const mathSource = el.getAttribute("data-math-source");
    if (mathSource !== null) {
      return el.getAttribute("data-math") === "block" ? `\n\n${mathSource}\n\n` : mathSource;
    }
    if (el.tagName === "BR") return "\n";
    if (el.tagName === "PRE") return `\n\n${el.textContent ?? ""}\n\n`;
  }

  let out = "";
  const children = Array.from(node.childNodes);
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    const part = serializeNode(child);
    if (!part) continue;
    if (child.nodeType === 1) {
      const tag = (child as Element).tagName;
      if (
        (tag === "TD" || tag === "TH") &&
        i > 0 &&
        out &&
        !out.endsWith("\t") &&
        !out.endsWith("\n")
      ) {
        out += "\t";
      }
    }
    out += part;
  }

  if (node.nodeType === 1 && BLOCK_TAGS.has((node as Element).tagName)) {
    const trimmed = out.replace(/^\n+|\n+$/g, "");
    return trimmed ? `\n\n${trimmed}\n\n` : "";
  }
  return out;
}

/**
 * Replaces rendered MathML nodes inside a user's selection with their original TeX source
 * (including delimiters) on copy, while leaving non-math selections to the browser's default copy.
 */
export function handleChatMarkdownCopy(event: ClipboardEvent<HTMLElement>): void {
  const clipboard = event.clipboardData;
  if (!clipboard) return;
  const active = document.activeElement;
  if (
    active &&
    (active.tagName === "INPUT" ||
      active.tagName === "TEXTAREA" ||
      (active as HTMLElement).isContentEditable)
  ) {
    return;
  }

  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;

  const original = selection.getRangeAt(0);
  if (!selectionTouchesMath(original)) return;

  const range = original.cloneRange();
  const startMath = closestElement(range.startContainer, "[data-math-source]");
  if (startMath) range.setStartBefore(startMath);
  const endMath = closestElement(range.endContainer, "[data-math-source]");
  if (endMath) range.setEndAfter(endMath);

  const text = serializeNode(range.cloneContents())
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!text) return;
  clipboard.setData("text/plain", text);
  event.preventDefault();
}
