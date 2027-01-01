// @vitest-environment ctrl-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { readDraftCitations, writeDraftCitations } from "../../../lib/composer/composer-draft";
import { ComposerQuotes } from "./composer-quotes";
import { usePageCitations } from "./use-page-citations";

it("clears a sent citation after cancelling an unchanged edit during send", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const key = "citation-cancel";
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let accept!: () => void;
  function Editor({ sending }: { sending: boolean }) {
    const citations = usePageCitations(key, null, () => {});
    return (
      <ComposerQuotes
        quotes={citations.items}
        actions={citations}
        onCancel={citations.clear}
        onSave={() => {}}
        onSend={() => {
          accept = citations.accepted;
        }}
        disabled={sending}
      />
    );
  }
  function edit() {
    act(() => host.querySelector<HTMLButtonElement>("[data-slot=popover-trigger]")!.click());
    return document.querySelector<HTMLTextAreaElement>('[data-testid="quote-comment"]')!;
  }
  try {
    writeDraftCitations(key, [
      {
        page: { id: "page", title: "Plan" },
        anchor: { section: "Goals" },
        text: "first",
        comment: "saved",
      },
    ]);
    act(() => root.render(<Editor sending={false} />));
    const field = edit();
    act(() => {
      field.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      );
    });
    act(() => root.render(<Editor sending />));
    const reopened = edit();
    act(() => {
      reopened.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(readDraftCitations(key)?.[0]?.comment).toBe("saved");
    act(() => accept());
    expect(readDraftCitations(key)).toBeUndefined();
  } finally {
    act(() => root.unmount());
    host.remove();
    writeDraftCitations(key, []);
    vi.unstubAllGlobals();
  }
});
