// @vitest-environment ctrl-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ComposerQuotes } from "./composer-quotes";

it("keeps a new quote open when only keyCode 229 marks Escape as an IME key", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const cancel = vi.fn();
  try {
    act(() =>
      root.render(
        <ComposerQuotes
          quotes={[{ key: "one", author: "Editor", text: "First passage" }]}
          actions={{ remove: vi.fn(), comment: vi.fn() }}
          onCancel={cancel}
          onSave={() => {}}
          onSend={() => {}}
          disabled={false}
        />,
      ),
    );
    const field = document.querySelector<HTMLTextAreaElement>('[data-testid="quote-comment"]')!;
    function pressEscape(keyCode: number) {
      act(() => {
        field.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", keyCode, bubbles: true, cancelable: true }),
        );
      });
    }
    pressEscape(229);
    expect(cancel).not.toHaveBeenCalled();
    expect(field.isConnected).toBe(true);
    pressEscape(27);
    expect(cancel).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
