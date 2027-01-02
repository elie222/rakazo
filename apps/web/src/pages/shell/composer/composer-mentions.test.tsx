// @vitest-environment ctrl-dom

import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ComposerMentionHighlights } from "./composer-mentions";

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

it("marks the highlight mirror untranslatable and tolerates translated text nodes on update", () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const mirrorRef = createRef<HTMLDivElement>();

  act(() => {
    root!.render(
      <ComposerMentionHighlights
        ref={mirrorRef}
        text={"hello\n"}
        bindings={[]}
        targets={[]}
        className="mirror"
      />,
    );
  });

  const mirror = mirrorRef.current!;
  expect(mirror.getAttribute("translate")).toBe("no");
  // No bare text nodes directly under the mirror container.
  for (const child of mirror.childNodes) {
    expect(child.nodeType).toBe(Node.ELEMENT_NODE);
  }

  // Simulate Safari/browser translate wrapping a text node in <font> inside its span.
  const textSpan = mirror.firstElementChild!;
  const textNode = textSpan.firstChild!;
  const font = document.createElement("font");
  textSpan.replaceChild(font, textNode);
  font.append(textNode);

  // Reconciling when the draft changes or clears must not throw NotFoundError on removeChild.
  act(() => {
    root!.render(
      <ComposerMentionHighlights
        ref={mirrorRef}
        text=""
        bindings={[]}
        targets={[]}
        className="mirror"
      />,
    );
  });

  expect(mirror.textContent).toBe("");
});
