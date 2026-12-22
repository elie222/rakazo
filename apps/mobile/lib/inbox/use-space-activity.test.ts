// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { fetchSpaceActivity } from "./activity";
import { useSpaceActivity } from "./use-space-activity";

vi.mock("../api/roster-signals", () => ({ useSpaceChanges: () => {} }));
vi.mock("./activity", () => ({ fetchSpaceActivity: vi.fn() }));

it("loads the selected space when activity was turned on during the switch", async () => {
  const root = createRoot(document.createElement("div"));
  const spaceActionRef = { current: { busy: false, recoveryId: null } };
  let view!: ReturnType<typeof useSpaceActivity>;
  function Pane({ activityMode }: { activityMode: boolean }) {
    view = useSpaceActivity({ hasSession: true, activityMode, inSight: true, spaceActionRef });
    return null;
  }

  try {
    act(() => root.render(createElement(Pane, { activityMode: false })));
    const refreshAfterSwitch = view.loadActivity;
    spaceActionRef.current.busy = true;
    act(() => root.render(createElement(Pane, { activityMode: true })));
    expect(fetchSpaceActivity).not.toHaveBeenCalled();

    spaceActionRef.current.busy = false;
    vi.mocked(fetchSpaceActivity).mockResolvedValueOnce({ active: [], recent: [] });
    await act(refreshAfterSwitch);
    expect(view.activityStatus).toBe("loaded");
  } finally {
    act(() => root.unmount());
  }
});

it("skips a pending switch refresh after the pane unmounts", async () => {
  const root = createRoot(document.createElement("div"));
  const spaceActionRef = { current: { busy: true, recoveryId: null } };
  let refreshAfterSwitch!: () => Promise<void>;
  function Pane() {
    refreshAfterSwitch = useSpaceActivity({
      hasSession: true,
      activityMode: true,
      inSight: true,
      spaceActionRef,
    }).loadActivity;
    return null;
  }

  vi.mocked(fetchSpaceActivity).mockClear();
  act(() => root.render(createElement(Pane)));
  act(() => root.unmount());
  spaceActionRef.current.busy = false;
  await refreshAfterSwitch();
  expect(fetchSpaceActivity).not.toHaveBeenCalled();
});
