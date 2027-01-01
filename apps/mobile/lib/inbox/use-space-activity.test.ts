// @vitest-environment ctrl-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useSpaceActivity } from "./use-space-activity";

it("loads the selected space when activity was turned on during the switch", async () => {
  const readActivity = vi.fn(async () => ({ active: [], recent: [] }));
  const root = createRoot(document.createElement("div"));
  const spaceActionRef = { current: { busy: false, recoveryId: null } };
  let view!: ReturnType<typeof useSpaceActivity>;
  function Pane({ activityMode }: { activityMode: boolean }) {
    view = useSpaceActivity({
      active: activityMode,
      inSight: true,
      readActivity,
      spaceActionRef,
    });
    return null;
  }

  try {
    act(() => root.render(createElement(Pane, { activityMode: false })));
    const refreshAfterSwitch = view.loadActivity;
    spaceActionRef.current.busy = true;
    act(() => root.render(createElement(Pane, { activityMode: true })));
    expect(readActivity).not.toHaveBeenCalled();

    spaceActionRef.current.busy = false;
    await act(refreshAfterSwitch);
    expect(view.activityStatus).toBe("loaded");
  } finally {
    act(() => root.unmount());
  }
});

it("skips a pending switch refresh after the pane unmounts", async () => {
  const readActivity = vi.fn(async () => ({ active: [], recent: [] }));
  const root = createRoot(document.createElement("div"));
  const spaceActionRef = { current: { busy: true, recoveryId: null } };
  let refreshAfterSwitch!: () => Promise<void>;
  function Pane() {
    refreshAfterSwitch = useSpaceActivity({
      active: true,
      inSight: true,
      readActivity,
      spaceActionRef,
    }).loadActivity;
    return null;
  }

  act(() => root.render(createElement(Pane)));
  act(() => root.unmount());
  spaceActionRef.current.busy = false;
  await refreshAfterSwitch();
  expect(readActivity).not.toHaveBeenCalled();
});
