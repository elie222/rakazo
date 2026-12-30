// @vitest-environment ctrl-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { remountShellForSpace, useSpaceEpoch } from "../space-switch";
import { useInboxNavigation } from "./use-sidebar-scroll";

it("keeps the inbox filter and scroll position when opening a chat in another Space remounts the shell", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);

  function ShellPage() {
    const epoch = useSpaceEpoch();
    const { scrollRef, filter, setFilter } = useInboxNavigation();
    return (
      <div key={epoch} ref={scrollRef}>
        <button type="button" onClick={() => setFilter("work")}>
          {filter}
        </button>
      </div>
    );
  }

  try {
    await act(async () => root.render(<ShellPage />));
    const original = container.firstElementChild!;
    await act(async () => original.querySelector("button")!.click());
    original.scrollTop = 640;

    await act(async () => remountShellForSpace(() => true));

    const remounted = container.firstElementChild!;
    expect(remounted).not.toBe(original);
    expect(remounted.scrollTop).toBe(640);
    expect(remounted.textContent).toBe("work");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
