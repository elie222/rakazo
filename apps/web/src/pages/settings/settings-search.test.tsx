// @vitest-environment ctrl-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useSettingsSearch } from "./settings-search";

let search: ReturnType<typeof useSettingsSearch>;

function Panel({ ready, language = false }: { ready: boolean; language?: boolean }) {
  search = useSettingsSearch(
    [{ id: "general", label: "General", icon: () => null }],
    [],
    false,
    "general",
    false,
  );
  return (
    <>
      <input ref={search.searchInput} />
      <div ref={search.scrollRef}>
        {ready && (
          <section>
            <h2 data-setting-label="">Notifications</h2>
            <button type="button">Sound</button>
          </section>
        )}
        {language && (
          <section>
            <h2 data-setting-label="">Language</h2>
            <button type="button">Choose</button>
          </section>
        )}
      </div>
    </>
  );
}

it.each(["wait", "refocus", "type", "sidebar", "replace"] as const)(
  "respects the latest intent while preferences load (%s)",
  async (action) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("rakazoDesktop", {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(() => root.render(<Panel ready={false} />));
      const input = search.searchInput.current!;
      if (action === "type") input.focus();
      await act(() => search.setQuery("Notifications"));
      const result = search.visible[0]!;
      await act(() => search.select(result.item.id, result.label));
      if (action === "refocus") await act(() => input.focus());
      if (action === "type") await act(() => search.setQuery("Language"));
      if (action === "sidebar") await act(() => search.select("general"));
      if (action === "replace") {
        await act(() => search.setQuery("Language"));
        await act(() => search.select("general", "Language"));
      }
      const previous = document.activeElement;
      await act(async () => {
        root.render(<Panel ready />);
      });
      const expected = action === "wait" ? host.querySelector("button") : previous;
      expect(document.activeElement).toBe(expected);
      if (action === "replace") {
        await act(async () => {
          root.render(<Panel ready language />);
        });
        expect(document.activeElement).toBe(host.querySelectorAll("button")[1]);
      }
    } finally {
      await act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  },
);
