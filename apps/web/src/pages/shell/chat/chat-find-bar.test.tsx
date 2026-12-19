// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, createRef } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatFindOverlay } from "./chat-find-overlay";

let container: HTMLDivElement;
let root: Root;
let outside: HTMLButtonElement;
let scopeElement: HTMLDivElement;
const onClose = vi.fn();

beforeEach(async () => {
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
  await act(async () => {
    root.render(
      <I18nProvider i18n={i18n}>
        <ChatFindOverlay
          scope={scope}
          inputRef={inputRef}
          onClose={onClose}
          onSearchingChange={vi.fn()}
        />
      </I18nProvider>,
    );
    await import("./chat-find-bar");
  });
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

const refresh = async () => {
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
};

it("counts a late ordinary match without scrolling away from the reader", async () => {
  vi.useFakeTimers();
  const rect = Object.getOwnPropertyDescriptor(Range.prototype, "getBoundingClientRect");
  try {
    scopeElement.dataset.testid = "transcript";
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => new DOMRect(0, 500, 20, 10),
    });
    type("late");
    scopeElement.firstElementChild!.append("late");
    await refresh();
    expect(status()).toBe("1/1");
    expect(scopeElement.scrollTop).toBe(0);
  } finally {
    if (rect) Object.defineProperty(Range.prototype, "getBoundingClientRect", rect);
    else Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    vi.useRealTimers();
  }
});

it("applies Enter to a new match before the count refreshes", () => {
  type("late");
  scopeElement.innerHTML =
    '<div data-message-id="m"><div data-handoff-body hidden>late</div></div>';
  act(() => {
    container
      .querySelector("input")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(status()).toBe("1/1");
  expect(scopeElement.querySelector("[data-handoff-body]")?.hasAttribute("hidden")).toBe(false);
});

it.each([false, true])(
  "does not replay Enter on future replies after an empty search (loading=%s)",
  async (loading) => {
    vi.useFakeTimers();
    try {
      const row = scopeElement.firstElementChild!;
      if (loading) row.setAttribute("data-history-loading", "");
      type("late");
      act(() => {
        container
          .querySelector("input")!
          .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      row.removeAttribute("data-history-loading");
      await refresh();
      scopeElement.insertAdjacentHTML(
        "beforeend",
        '<div data-message-id="reply"><div data-handoff-body hidden>late</div></div>',
      );
      await refresh();
      expect(status()).toBe("0/1");
      expect(scopeElement.querySelector("[data-handoff-body]")?.hasAttribute("hidden")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("waits for navigation before opening a handoff matched by a prefix", () => {
  scopeElement.innerHTML =
    '<div data-message-id="m1"><div data-handoff-body hidden>apple</div><div data-handoff-body hidden>application</div></div>';
  const [first, second] = scopeElement.querySelectorAll<HTMLElement>("[data-handoff-body]");
  type("app");
  expect(status()).toBe("0/2");
  type("application");
  expect(first!.hidden).toBe(true);
  expect(second!.hidden).toBe(true);
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="Next match"]')!.click());
  expect(second!.hidden).toBe(false);
  expect(status()).toBe("1/1");
});

it("starts Previous at the last match after a live update with a hidden first hit", async () => {
  vi.useFakeTimers();
  try {
    scopeElement.innerHTML =
      '<div data-message-id="m1"><div data-handoff-body hidden>first hit</div><div data-handoff-body hidden>last hit</div></div>';
    type("hit");
    scopeElement.firstElementChild!.append("more");
    await refresh();
    expect(status()).toBe("0/2");
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Previous match"]')!.click());
    expect(status()).toBe("2/2");
    expect(scopeElement.querySelector("[data-handoff-body][hidden]")?.textContent).toBe(
      "first hit",
    );
  } finally {
    vi.useRealTimers();
  }
});

it.each(["", '<div data-message-id="new">recent</div>'])(
  "applies Enter when matching history arrives after %s",
  async (initial) => {
    vi.useFakeTimers();
    try {
      scopeElement.innerHTML = `<div data-history-loading>${initial}</div>`;
      type("late");
      act(() => {
        container
          .querySelector("input")!
          .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      scopeElement.innerHTML =
        '<div data-message-id="m"><div data-handoff-body hidden>late</div></div>';
      await refresh();
      expect(status()).toBe("1/1");
      expect(scopeElement.querySelector("[data-handoff-body]")?.hasAttribute("hidden")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("waits for navigation before opening a late handoff match", async () => {
  vi.useFakeTimers();
  try {
    type("late");
    const panel = document.createElement("div");
    panel.dataset.handoffBody = "";
    panel.hidden = true;
    panel.textContent = "late";
    scopeElement.firstElementChild!.append(panel);
    await refresh();

    expect(panel.hidden).toBe(true);
    expect(status()).toBe("0/1");
    act(() => {
      container
        .querySelector("input")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(panel.hidden).toBe(false);
    expect(status()).toBe("1/1");
  } finally {
    vi.useRealTimers();
  }
});

it("continues from the same match after sorting moves its table row", () => {
  const message = scopeElement.firstElementChild!;
  message.innerHTML =
    "<table><tbody><tr><td>hit a</td></tr><tr><td>hit b</td></tr></tbody></table>";
  type("hit");
  const body = message.querySelector("tbody")!;
  body.append(body.rows[0]!);
  act(() => {
    container
      .querySelector("input")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(status()).toBe("1/2");
});

it("continues from the collapsed middle result without jumping on live replacements", async () => {
  vi.useFakeTimers();
  try {
    const message = scopeElement.firstElementChild!;
    message.innerHTML = "hit<div data-handoff-body hidden>hit</div><span>hit</span>";
    const panel = message.querySelector("div")!;
    const step = () =>
      act(() => {
        container
          .querySelector("input")!
          .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
    type("hit");
    step();
    expect(status()).toBe("2/3");
    panel.hidden = true;
    await refresh();
    step();
    expect.soft(status()).toBe("3/3");
    const saved = document.createElement("div");
    saved.dataset.handoffBody = "";
    saved.hidden = true;
    saved.textContent = "hit";
    message.querySelector("span")!.replaceWith(saved);
    await refresh();
    expect(saved.hidden).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("enables navigation when Enter sees a renderer before the scheduled rescan", () => {
  type("needle");
  scopeElement.firstElementChild!.setAttribute("data-search-pending", "");
  act(() => {
    container
      .querySelector("input")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(status()).toBe("…");
  expect(container.querySelector<HTMLButtonElement>('[aria-label="Next match"]')!.disabled).toBe(
    false,
  );
});

it.each(["data-history-loading", "data-search-pending"])(
  "queues the Find arrows while waiting for %s",
  async (marker) => {
    const row = scopeElement.firstElementChild!;
    row.setAttribute(marker, "");
    type("needle");
    const arrow = (direction: string) =>
      container.querySelector<HTMLButtonElement>(`[aria-label="${direction} match"]`)!;
    act(() => arrow("Previous").click());
    await act(async () => {
      row.textContent = "needle needle needle";
      row.removeAttribute(marker);
    });
    expect(status()).toBe("3/3");
    type("absent");
    expect(arrow("Next").disabled).toBe(true);
  },
);

it.each([true, false])(
  "waits for complete history before wrapping navigation (previous=%s)",
  async (previous) => {
    vi.useFakeTimers();
    try {
      scopeElement.innerHTML = "<div data-history-loading></div>";
      type("match");
      act(() => {
        container
          .querySelector("input")!
          .dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", shiftKey: previous, bubbles: true }),
          );
      });
      const history = scopeElement.firstElementChild!;
      history.innerHTML = '<div data-message-id="a">match</div>';
      await refresh();
      history.insertAdjacentHTML("beforeend", '<div data-message-id="b">match match</div>');
      history.removeAttribute("data-history-loading");
      await refresh();
      expect(status()).toBe(previous ? "3/3" : "2/3");
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([true, false])(
  "steps from the selected hit after prepending history (previous=%s)",
  async (previous) => {
    vi.useFakeTimers();
    try {
      const row = scopeElement.firstElementChild!;
      row.textContent = "hit hit hit";
      type("hit");
      const enter = (shiftKey: boolean) =>
        act(() => {
          container
            .querySelector("input")!
            .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey, bubbles: true }));
        });
      enter(false);
      expect(status()).toBe("2/3");
      row.setAttribute("data-history-loading", "");
      enter(previous);
      scopeElement.insertAdjacentHTML("afterbegin", '<div data-message-id="older">hit hit</div>');
      row.removeAttribute("data-history-loading");
      await refresh();
      expect(status()).toBe(previous ? "3/5" : "5/5");
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each([true, false])(
  "uses newly mounted matches before the count refreshes (previous=%s)",
  (previous) => {
    const row = scopeElement.firstElementChild!;
    row.textContent = "hit hit";
    type("hit");
    row.setAttribute("data-history-loading", "");
    scopeElement.insertAdjacentHTML("afterbegin", '<div data-message-id="older">hit hit</div>');
    row.removeAttribute("data-history-loading");
    act(() => {
      container
        .querySelector("input")!
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", shiftKey: previous, bubbles: true }),
        );
    });
    expect(status()).toBe(previous ? "2/4" : "4/4");
  },
);

it.each([true, false])(
  "keeps navigation until closed formulas render (previous=%s)",
  async (previous) => {
    const row = scopeElement.firstElementChild!;
    row.innerHTML =
      "<div data-handoff-body hidden><span hidden data-search-boundary data-search-pending></span></div>";
    const panel = row.firstElementChild!;
    type("β");
    act(() => {
      container
        .querySelector("input")!
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", shiftKey: previous, bubbles: true }),
        );
    });
    await act(async () => {
      panel.innerHTML = "<math><mi>β</mi></math> and <math><mi>β</mi></math>";
    });
    expect(panel.hasAttribute("hidden")).toBe(false);
    expect(status()).toBe(previous ? "2/2" : "1/2");
  },
);

it("wraps queued Previous after both pending renderers settle", async () => {
  vi.useFakeTimers();
  try {
    const row = scopeElement.firstElementChild!;
    row.innerHTML = "<span data-search-pending></span><span data-search-pending></span>";
    type("hit");
    act(() => {
      container
        .querySelector("input")!
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }),
        );
    });
    row.firstElementChild!.replaceWith("hit ");
    await refresh();
    row.lastElementChild!.replaceWith("hit");
    await refresh();
    expect(status()).toBe("2/2");
  } finally {
    vi.useRealTimers();
  }
});

it("reveals invalid diagram source when Enter precedes the parse result", async () => {
  const row = scopeElement.firstElementChild!;
  row.innerHTML =
    "<div data-handoff-body hidden><span hidden data-search-boundary data-search-pending></span></div>";
  const panel = row.firstElementChild!;
  type("BROKEN");
  act(() => {
    container
      .querySelector("input")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await act(async () => {
    panel.innerHTML = "<pre><code>BROKEN diagram</code></pre>";
  });
  expect(panel.hasAttribute("hidden")).toBe(false);
  expect(status()).toBe("1/1");
});

it("reuses the highlighted matches when stepping through unchanged messages", () => {
  const highlights = new Map();
  vi.stubGlobal("CSS", { ...CSS, highlights });
  vi.stubGlobal(
    "Highlight",
    class extends Set<Range> {
      constructor(...ranges: Range[]) {
        super(ranges);
      }
    },
  );
  scopeElement.firstElementChild!.textContent = "hit hit hit";
  type("hit");
  const matches = highlights.get("rk-find");
  expect(matches.size).toBe(3);
  act(() => {
    container
      .querySelector("input")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(status()).toBe("2/3");
  expect(highlights.get("rk-find")).toBe(matches);
  expect(highlights.get("rk-find-current").has([...matches][1])).toBe(true);
});

it.each([true, false])(
  "navigates known matches while a diagram is pending (previous=%s)",
  (previous) => {
    scopeElement.firstElementChild!.innerHTML =
      "hit hit hit<div data-handoff-body hidden><span hidden data-search-boundary data-search-pending></span></div>";
    type("hit");
    act(() => {
      container
        .querySelector("input")!
        .dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", shiftKey: previous, bubbles: true }),
        );
    });
    expect(status()).toBe(previous ? "3/3" : "2/3");
  },
);

it("applies queued navigation when history arrives before an unrelated diagram", async () => {
  const row = scopeElement.firstElementChild!;
  row.innerHTML = "<div data-history-loading></div><span hidden data-search-pending></span>";
  type("hit");
  act(() => {
    container
      .querySelector("input")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await act(async () => {
    row.firstElementChild!.replaceWith("hit hit");
  });
  expect(status()).toBe("2/2");
});

it.each(["data-history-loading", "data-search-pending"])(
  "expires a queued step during a long wait for %s",
  async (marker) => {
    vi.useFakeTimers();
    try {
      const row = scopeElement.firstElementChild!;
      row.innerHTML = `<div data-handoff-body hidden><span hidden ${marker}></span></div>`;
      const panel = row.firstElementChild!;
      type("late");
      act(() => {
        container
          .querySelector("input")!
          .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(16000);
      });
      panel.textContent = "late";
      await refresh();
      expect(panel.hasAttribute("hidden")).toBe(true);
      expect(status()).toBe("0/1");
    } finally {
      vi.useRealTimers();
    }
  },
);
