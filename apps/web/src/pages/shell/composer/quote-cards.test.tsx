// @vitest-environment jsdom
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import type { Mock } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QuoteCard } from "./quote-cards";
import { QuoteStrips } from "./quote-cards";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw(strings, ...values),
  }),
}));

let container: HTMLDivElement;
let root: Root;
let onRemove: Mock<(index: number) => void>;
let onSetComment: Mock<(index: number, comment: string) => void>;
let onCancel: Mock<() => void>;
let focusField: Mock<() => void>;

const cards: QuoteCard[] = [
  { id: "pick-1", excerpt: "A first excerpt", author: "Ada", comment: "why this one" },
  { id: "pick-2", excerpt: "A second excerpt", author: "You" },
];

function render(next: QuoteCard[] = cards) {
  act(() =>
    root.render(
      <QuoteStrips
        cards={next}
        onRemove={onRemove}
        onSetComment={onSetComment}
        onCancel={onCancel}
        focusField={focusField}
      />,
    ),
  );
}

const many = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: `pick-${index}`,
    excerpt: `Excerpt ${index}`,
  }));

const all = (testId: string) => [
  ...container.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`),
];

const editor = () => container.querySelector<HTMLTextAreaElement>("textarea");

function type(field: HTMLTextAreaElement, value: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  act(() => {
    setValue?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function press(field: HTMLElement, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => void field.dispatchEvent(event));
  return event;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  onRemove = vi.fn<(index: number) => void>();
  onSetComment = vi.fn<(index: number, comment: string) => void>();
  onCancel = vi.fn<() => void>();
  focusField = vi.fn<() => void>();
});
const jsdomScrollIntoView = Element.prototype.scrollIntoView;
afterEach(() => {
  Element.prototype.scrollIntoView = jsdomScrollIntoView;
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("QuoteStrips", () => {
  it("stacks every quote as a strip in a vertical list, first quote on top", () => {
    render();

    const list = container.querySelector('[data-testid="quote-strips"]')!;
    expect(list.tagName).toBe("UL");
    expect(list.className).toContain("flex-col");
    expect(list.className).not.toContain("overflow-x-auto");
    const strips = all("quote-strip");
    expect(strips).toHaveLength(2);
    for (const strip of strips) expect(strip.tagName).toBe("LI");
    expect(strips[0]!.textContent).toContain("A first excerpt");
    expect(strips[1]!.textContent).toContain("A second excerpt");
  });

  it("shows the reply under its quote, only on strips that have one", () => {
    render();

    const [first, second] = all("quote-strip");
    expect(first!.querySelector('[data-testid="quote-strip-reply"]')!.textContent).toBe(
      "why this one",
    );
    expect(first!.querySelector('[data-testid="quote-strip-reply"]')!.className).toContain(
      "line-clamp-2",
    );
    expect(second!.querySelector('[data-testid="quote-strip-reply"]')).toBeNull();
  });

  it("removes the quote whose x is pressed, by its place", () => {
    render();

    act(() => all("quote-strip-remove")[1]!.click());

    expect(onRemove).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("hands focus to the next strip's x after a removal", () => {
    render(many(3));
    act(() => all("quote-strip-remove")[1]!.click());
    render(many(3).filter((_, index) => index !== 1));

    expect(document.activeElement).toBe(all("quote-strip-remove")[1]);
    expect(focusField).not.toHaveBeenCalled();
  });

  it("hands focus to the message field after removing the last strip", () => {
    render(many(3));
    act(() => all("quote-strip-remove")[2]!.click());
    render(many(2));

    expect(focusField).toHaveBeenCalledOnce();
  });

  it("turns a strip's reply into a field on click, filled with the reply", () => {
    render();

    const edit = all("quote-strip-edit")[0]!;
    expect(edit.tagName).toBe("BUTTON");
    expect(edit.getAttribute("aria-label")).toBe("Edit reply to quote: A first excerpt");
    act(() => edit.click());

    expect(editor()!.value).toBe("why this one");
    expect(document.activeElement).toBe(editor());
    expect(editor()!.getAttribute("placeholder")).toBe("Reply to this quote…");
    expect(all("quote-strip")[0]!.hasAttribute("data-editing")).toBe(true);
    expect(all("quote-strip")[1]!.hasAttribute("data-editing")).toBe(false);
  });

  it("saves the reply on Enter and hands the focus to the message field", () => {
    render();
    act(() => all("quote-strip-edit")[1]!.click());
    type(editor()!, "because");

    const enter = press(editor()!, "Enter");

    expect(enter.defaultPrevented).toBe(true);
    expect(onSetComment).toHaveBeenCalledExactlyOnceWith(1, "because");
    expect(editor()).toBeNull();
    expect(focusField).toHaveBeenCalledOnce();
  });

  it("saves the reply when the field loses focus", () => {
    render();
    act(() => all("quote-strip-edit")[1]!.click());
    type(editor()!, "on blur");

    act(() => editor()!.blur());

    expect(onSetComment).toHaveBeenCalledExactlyOnceWith(1, "on blur");
    expect(editor()).toBeNull();
  });

  it("cancels the edit on Escape without saving or dropping the quotes", () => {
    render();
    act(() => all("quote-strip-edit")[0]!.click());
    type(editor()!, "never mind");

    press(editor()!, "Escape");

    expect(editor()).toBeNull();
    expect(onSetComment).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(all("quote-strip-edit")[0]);
  });

  it("keeps a strip's open editor when the quotes ahead of it go", () => {
    render();
    act(() => all("quote-strip-edit")[1]!.click());
    type(editor()!, "unsent");
    const field = editor();

    render([cards[1]!]);

    expect(editor()).toBe(field);
    expect(editor()!.value).toBe("unsent");
    press(editor()!, "Enter");
    expect(onSetComment).toHaveBeenCalledExactlyOnceWith(0, "unsent");
  });

  it("cancels the whole reply on Escape unless something handled it, even a panel opened later", async () => {
    render();
    const pressEscape = () =>
      act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
      });
    // A panel opened after the quotes owns Escape while it is open, as the group panel does.
    const closePanel = vi.fn();
    const panel = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      closePanel();
    };
    window.addEventListener("keydown", panel);
    await pressEscape();
    window.removeEventListener("keydown", panel);
    expect(closePanel).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();

    await pressEscape();
    expect(onCancel).toHaveBeenCalledOnce();
  });
});
