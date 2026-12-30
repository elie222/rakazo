export const message =
  "Drop the `@vitest-environment jsdom` pragma from tests that do not use DOM or browser APIs. Leaving it on forces the file into Vitest's slower isolated jsdom pool.";

export const include = ["{packages,apps}/**/*.test.{ts,tsx}"];

// Mermaid delegates SVG sanitization/rendering to DOMPurify & DOM APIs under the hood.
export const exclude = [
  "packages/chat-ui/src/mermaid.security.test.ts",
  "packages/chat-ui/src/mermaid.web.test.ts",
  "packages/chat-ui/src/mermaid.load.web.test.ts",
];

const pragma = /@vitest-environment\s+(?:jsdom|ctrl-dom)\b/;
const domApi =
  /\b(document|window|HTMLElement|Element|Node|Event|CustomEvent|KeyboardEvent|MouseEvent|PointerEvent|DragEvent|ClipboardEvent|MutationObserver|ResizeObserver|IntersectionObserver|localStorage|sessionStorage|navigator|location|history|matchMedia|getComputedStyle|requestAnimationFrame|createRoot|render|act|DOMParser|DOMException|Range|Selection|ShadowRoot)\b/;

export function count(text) {
  const match = pragma.exec(text);
  if (!match || domApi.test(text)) return [];
  const line = text.slice(0, match.index).split("\n").length;
  return [{ line, text: text.split("\n")[line - 1].trim() }];
}
