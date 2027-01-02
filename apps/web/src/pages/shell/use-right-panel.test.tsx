// @vitest-environment ctrl-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import {
  readRightPanelState,
  rightPanelStorageKey,
  writeRightPanelState,
} from "./right-panel-state";
import { useRightPanel, useRightPanelRestore } from "./use-right-panel";

function withPanel(
  run: (
    render: (target?: string, loaded?: boolean) => ReturnType<typeof useRightPanel>,
    bot: string,
  ) => void,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const group = rightPanelStorageKey("user", "space", "group", "group");
  const bot = rightPanelStorageKey("user", "space", "bot", "bot");
  writeRightPanelState(group, "group-settings");
  writeRightPanelState(bot, "routine", "saved");
  const root = createRoot(document.createElement("div"));
  const searchParams = new URLSearchParams();
  let current!: ReturnType<typeof useRightPanel>;
  function Shell({ target, loaded }: { target?: string; loaded: boolean }) {
    current = useRightPanel({ searchParams, setSearchParams: () => {} });
    useRightPanelRestore({
      rightPanel: current,
      userId: "user",
      spaceId: "space",
      inGroup: target === "group",
      panelTarget: target,
      activeId: target === "bot" ? target : undefined,
      routines: [],
      routinesBotId: loaded ? "bot" : null,
      searchParams,
      editingRoutineId: undefined,
      restoreRoutine: () => {},
      leaveRoutine: () => {},
    });
    return null;
  }
  try {
    run((target, loaded = false) => {
      act(() => root.render(<Shell target={target} loaded={loaded} />));
      return current;
    }, bot);
  } finally {
    act(() => root.unmount());
    localStorage.removeItem(group);
    localStorage.removeItem(bot);
    vi.unstubAllGlobals();
  }
}

it("closes group settings while the next bot's saved routine is loading", () => {
  withPanel((render, bot) => {
    expect(render("group").panel).toBe("group-settings");
    expect(render("bot").panel).toBeNull();
    expect(readRightPanelState(bot)).toEqual({ panel: "routine", routineId: "saved" });
    expect(render("bot", true).panel).toBe("routines");
  });
});

it("consumes a panel choice when the same chat regains its key", () => {
  withPanel((render) => {
    expect(render("group").panel).toBe("group-settings");
    const pending = render();
    act(() => pending.setPanel("create-group"));
    expect(render("group").panel).toBe("create-group");
    expect(render("bot", true).panel).toBe("routines");
  });
});

it("slides the panel for the person using it, not for a chat that opens with it", () => {
  withPanel((render) => {
    const shown = (target: string, loaded?: boolean) => {
      const { panel, sidePanelProps } = render(target, loaded);
      return [panel, sidePanelProps.slides];
    };
    expect(shown("group")).toEqual(["group-settings", false]);
    act(() => render("group").setPanel(null));
    expect(shown("group")).toEqual([null, true]);
    act(() => render("group").setPanel("group-settings"));
    // The bot's saved routine is still loading, so its panel arrives after the chat is on screen.
    expect(shown("bot")).toEqual([null, false]);
    expect(shown("bot", true)).toEqual(["routines", true]);
    expect(shown("group")).toEqual(["group-settings", false]);
  });
});
