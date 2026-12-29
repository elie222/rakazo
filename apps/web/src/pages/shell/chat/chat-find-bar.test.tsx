// @vitest-environment ctrl-dom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatFindBar } from "./chat-find-bar";

let container: HTMLDivElement;
let root: Root;
let outside: HTMLButtonElement;
let scopeElement: HTMLDivElement;
const onClose = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.load("en", {});
  i18n.activate("en");
  onClose.mockReset();
  container = document.createElement("div");
  outside = document.createElement("button");
  scopeElement = document.createElement("div");
  scopeElement.innerHTML = '<div data-message-id="m1">hello world</div>';
  document.body.append(container, outside, scopeElement);
  root = createRoot(container);
  const scope = { current: scopeElement };
  const inputRef = createRef<HTMLInputElement>();
  act(() =>
    root.render(
      <I18nProvider i18n={i18n}>
        <ChatFindBar scope={scope} inputRef={inputRef} onClose={onClose} />
      </I18nProvider>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  outside.remove();
  scopeElement.remove();
  vi.unstubAllGlobals();
});

function pressEscape(target: Element, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

it("closes on Escape from inside the bar", () => {
  pressEscape(container.querySelector("input") as HTMLInputElement);
  expect(onClose).toHaveBeenCalledOnce();
});

it("closes on Escape while focus is elsewhere in the window", () => {
  outside.focus();
  pressEscape(outside);
  expect(onClose).toHaveBeenCalledOnce();
});

it("stays open for an Escape a menu or dialog already consumed", () => {
  outside.addEventListener("keydown", (event) => event.preventDefault());
  pressEscape(outside);
  expect(onClose).not.toHaveBeenCalled();
});

it("stays open for the Escape that ends an IME composition", () => {
  pressEscape(outside, { isComposing: true });
  pressEscape(outside, { keyCode: 229 });
  expect(onClose).not.toHaveBeenCalled();
});

function type(value: string) {
  const input = container.querySelector("input") as HTMLInputElement;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const status = () => container.querySelector("[aria-live]")?.textContent;

it("shows nothing before a query, a position for a match, and No matches when nothing matches", () => {
  expect(status()).toBeUndefined();
  type("world");
  expect(status()).toBe("1/1");
  type("zzz");
  expect(status()).toBe("No matches");
  type("   ");
  expect(status()).toBeUndefined();
});

it("keeps the second occurrence selected as the reply streams", async () => {
  vi.useFakeTimers();
  try {
    const text = scopeElement.firstElementChild!.firstChild!;
    text.nodeValue = "hello hello";
    type("hello");
    const input = container.querySelector("input")!;
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(status()).toBe("2/2");
    text.nodeValue = "hello hello hello";
    await act(async () => {});
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(status()).toBe("2/3");
  } finally {
    vi.useRealTimers();
  }
});

it("does not step to the next match on an IME composition Enter", () => {
  scopeElement.innerHTML = '<div data-message-id="m1">alpha alpha</div>';
  type("alpha");
  expect(status()).toBe("1/2");
  const input = container.querySelector("input") as HTMLInputElement;
  for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...init }));
    });
    expect(status()).toBe("1/2");
  }
  act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(status()).toBe("2/2");
});

it("keeps the first returning match selected when older history arrives", async () => {
  vi.useFakeTimers();
  try {
    type("world");
    const message = scopeElement.firstElementChild!;
    async function refresh() {
      await act(async () => {});
      act(() => {
        vi.advanceTimersByTime(250);
      });
    }
    message.textContent = "hello";
    await refresh();
    expect(status()).toBe("No matches");
    message.textContent = "hello world";
    await refresh();
    expect(status()).toBe("1/1");
    scopeElement.insertAdjacentHTML("afterbegin", '<div data-message-id="older">world</div>');
    await refresh();
    expect(status()).toBe("2/2");
  } finally {
    vi.useRealTimers();
  }
});

it("finds text in a closed handoff and opens it", () => {
  scopeElement.innerHTML =
    '<div data-testid="transcript"><div data-message-id="m1"><div data-handoff hidden="until-found">Check the venue</div></div></div>';
  const panel = scopeElement.querySelector("[data-handoff]")!;
  // jsdom does no layout.
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  const opened = vi.fn();
  panel.addEventListener("beforematch", opened);
  const input = container.querySelector("input") as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "venue");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(container.textContent).toContain("1/1");
  expect(opened).toHaveBeenCalledOnce();
  expect(panel.hasAttribute("hidden")).toBe(false);
});
