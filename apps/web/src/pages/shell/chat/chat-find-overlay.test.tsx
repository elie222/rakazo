// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createRef, use } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ChatColumn } from "./chat-column";
import { SearchClosedHandoffs } from "./handoff-search";

function Transcript() {
  const searching = use(SearchClosedHandoffs);
  return (
    <p data-message-id="m" data-history-loading="">
      Transcript{searching && " closed handoff"}
    </p>
  );
}

function setup() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.load("en", {});
  i18n.activate("en");
  const container = document.createElement("div");
  const draft = document.createElement("textarea");
  draft.value = "Draft";
  document.body.append(container, draft);
  draft.focus();
  const root = createRoot(container);
  const close = vi.fn();
  const inputRef = createRef<HTMLInputElement>();
  const client = new QueryClient();
  const render = (findOpen: boolean) =>
    act(() => {
      root.render(
        <I18nProvider i18n={i18n}>
          <QueryClientProvider client={client}>
            <ChatColumn
              findOpen={findOpen}
              findInputRef={inputRef}
              onCloseFind={close}
              drawerOpen={false}
              covered={false}
              composer={null}
              header={null}
            >
              <Transcript />
            </ChatColumn>
          </QueryClientProvider>
        </I18nProvider>,
      );
    });
  return {
    container,
    draft,
    close,
    inputRef,
    render,
    cleanup() {
      act(() => root.unmount());
      container.remove();
      draft.remove();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    },
  };
}

it("takes focus from the draft immediately and keeps the query when Find loads", async () => {
  const { container, draft, close, inputRef, render, cleanup } = setup();
  vi.stubGlobal("rakazoDesktop", {});
  try {
    render(true);
    const input = inputRef.current!;
    expect(document.activeElement).toBe(input);
    expect(container.textContent).toContain("Transcript");
    const type = (value: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    expect(container.textContent).not.toContain("closed handoff");
    type("   ");
    expect(container.textContent).not.toContain("closed handoff");
    type("query");
    expect(container.textContent).toContain("closed handoff");
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }),
      );
    });

    await act(async () => {
      await import("./chat-find-bar");
    });
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("query");
    expect(container.textContent).toContain("…");
    vi.useFakeTimers();
    const panel = document.createElement("div");
    panel.dataset.handoffBody = "";
    panel.hidden = true;
    panel.textContent = "query query query";
    await act(async () => {
      const message = container.querySelector("[data-message-id]")!;
      message.removeAttribute("data-history-loading");
      message.append(panel);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(container.textContent).toContain("3/3");
    expect(panel.hidden).toBe(false);
    type("");
    expect(container.textContent).not.toContain("closed handoff");
    type("query");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(close).toHaveBeenCalledOnce();
    render(false);
    render(true);
    expect(container.textContent).not.toContain("closed handoff");
    expect(draft.value).toBe("Draft");
  } finally {
    cleanup();
  }
});

it("keeps closed handoffs available to native browser Find", () => {
  const { container, render, cleanup } = setup();
  const supported = "onbeforematch" in document;
  if (!supported)
    Object.defineProperty(document, "onbeforematch", { configurable: true, value: null });
  try {
    render(false);
    expect(container.textContent).toContain("closed handoff");
    render(true);
    expect(container.textContent).toContain("closed handoff");
  } finally {
    if (!supported) Reflect.deleteProperty(document, "onbeforematch");
    cleanup();
  }
});
