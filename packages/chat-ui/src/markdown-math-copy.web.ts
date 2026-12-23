import katex from "katex";
import type { ClipboardEvent } from "react";

const MAX_EQUATION_LENGTH = 4096;

function normalizeKatexTex(tex: string): string {
  return tex
    .replace(/\r\n?/g, "\n")
    .replace(/\\begin\{(eqnarray|multline)\*?\}/g, "\\begin{aligned}")
    .replace(/\\end\{(eqnarray|multline)\*?\}/g, "\\end{aligned}")
    .replace(/\\(?:begin|end)\{equation\*?\}/g, "")
    .replace(/\\label\{[^{}]*\}/g, "")
    .replace(/\\(?:nonumber|notag)\b/g, "");
}

export function renderChatMath(tex: string, displayMode: boolean): string | undefined {
  if (!tex || tex.length > MAX_EQUATION_LENGTH) return undefined;
  const normalized = normalizeKatexTex(tex);
  if (!normalized.trim()) return undefined;
  try {
    return katex.renderToString(normalized, {
      displayMode,
      output: "mathml",
      trust: false,
      maxSize: 20,
      maxExpand: 250,
    });
  } catch (error) {
    if (error instanceof katex.ParseError || error instanceof RangeError) return undefined;
    throw error;
  }
}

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

type CopyPart = { text: string; raw?: boolean };

function normalizeProseText(text: string): string {
  return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
}

function serializeParts(node: Node): CopyPart[] {
  if (node.nodeType === 3) {
    const value = node.nodeValue ?? "";
    return value ? [{ text: value }] : [];
  }
  if (node.nodeType !== 1 && node.nodeType !== 11) return [];

  if (node.nodeType === 1) {
    const el = node as Element;
    const mathSource = el.getAttribute("data-math-source");
    if (mathSource !== null) {
      return el.getAttribute("data-math") === "block"
        ? [{ text: "\n\n" }, { text: mathSource, raw: true }, { text: "\n\n" }]
        : [{ text: mathSource, raw: true }];
    }
    if (el.tagName === "BR") return [{ text: "\n" }];
    if (el.tagName === "PRE") {
      return [
        { text: "\n\n" },
        { text: (el.textContent ?? "").replace(/\n$/, ""), raw: true },
        { text: "\n\n" },
      ];
    }
  }

  const out: CopyPart[] = [];
  const children = Array.from(node.childNodes);
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    const childParts = serializeParts(child);
    if (childParts.length === 0) continue;
    if (child.nodeType === 1) {
      const tag = (child as Element).tagName;
      const last = out.at(-1)?.text ?? "";
      if (
        (tag === "TD" || tag === "TH") &&
        i > 0 &&
        last &&
        !last.endsWith("\t") &&
        !last.endsWith("\n")
      ) {
        out.push({ text: "\t" });
      }
    }
    out.push(...childParts);
  }

  if (node.nodeType === 1 && BLOCK_TAGS.has((node as Element).tagName) && out.length > 0) {
    return [{ text: "\n\n" }, ...out, { text: "\n\n" }];
  }
  return out;
}

function assembleCopyText(parts: CopyPart[]): string {
  const merged: CopyPart[] = [];
  for (const part of parts) {
    const prev = merged.at(-1);
    if (!part.raw && prev && !prev.raw) {
      prev.text += part.text;
    } else {
      merged.push({ ...part });
    }
  }

  let out = "";
  for (let i = 0; i < merged.length; i++) {
    const part = merged[i]!;
    if (part.raw) {
      out += part.text;
      continue;
    }
    let chunk = normalizeProseText(part.text);
    if (i === 0) chunk = chunk.replace(/^\s+/, "");
    if (i === merged.length - 1) chunk = chunk.replace(/\s+$/, "");
    out += chunk;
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

  const text = assembleCopyText(serializeParts(range.cloneContents()));
  if (!text) return;
  clipboard.setData("text/plain", text);
  event.preventDefault();
}
