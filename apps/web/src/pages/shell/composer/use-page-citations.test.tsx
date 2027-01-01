// @vitest-environment ctrl-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { readDraftCitations, writeDraftCitations } from "../../../lib/composer/composer-draft";
import { createPageSession } from "../../../lib/pages/pages";
import { usePageCitations } from "./use-page-citations";

it("keeps both passages offered before the composer rerenders", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const session = createPageSession();
  session.dock.set({ page: { id: "page", title: "Plan" } });
  const root = createRoot(document.createElement("div"));
  const key = "citation-batch";
  function Composer() {
    usePageCitations(key, session, () => {});
    return null;
  }
  try {
    act(() => root.render(<Composer />));
    act(() => {
      for (const text of ["first", "second"])
        session.offerCitation({ anchor: { section: "Goals" }, text });
    });
    expect(readDraftCitations(key)?.map((quote) => quote.text)).toEqual(["first", "second"]);
  } finally {
    act(() => root.unmount());
    writeDraftCitations(key, []);
    vi.unstubAllGlobals();
  }
});
