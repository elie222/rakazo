import type { RunActivityRow } from "@rakazo/contracts";
import type { RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { fetchSpaceActivity } from "./activity";

export type SpaceActivityStatus = "loading" | "loaded" | "failed";

/** The Space's running and recent work, read while the activity view is on and in sight. */
export function useSpaceActivity({
  active,
  inSight,
  readActivity,
  spaceActionRef,
}: {
  active: boolean;
  inSight: boolean;
  readActivity: typeof fetchSpaceActivity;
  spaceActionRef: RefObject<{ busy: boolean; recoveryId: string | null }>;
}) {
  const [activity, setActivity] = useState<{ active: RunActivityRow[]; recent: RunActivityRow[] }>({
    active: [],
    recent: [],
  });
  const [activityStatus, setActivityStatus] = useState<SpaceActivityStatus>("loading");
  const activityRequestId = useRef(0);

  // A space switch can finish after the view changes or unmounts.
  const enabled = useRef<boolean | null>(null);
  useLayoutEffect(() => {
    enabled.current = active;
    return () => {
      enabled.current = null;
      activityRequestId.current += 1;
    };
  }, [active]);

  const clearActivity = useCallback(() => {
    setActivity({ active: [], recent: [] });
    setActivityStatus("loading");
  }, []);

  const loadActivity = useCallback(async () => {
    if (spaceActionRef.current.busy || spaceActionRef.current.recoveryId) return;
    if (enabled.current === null) return;
    if (!enabled.current) {
      activityRequestId.current += 1;
      clearActivity();
      return;
    }
    const requestId = ++activityRequestId.current;
    try {
      const next = await readActivity();
      if (requestId !== activityRequestId.current) return;
      setActivity(next);
      setActivityStatus("loaded");
    } catch {
      // Keep the last good snapshot on transient RPC failures; only drop stale responses.
      if (requestId !== activityRequestId.current) return;
      setActivityStatus("failed");
    }
  }, [clearActivity, readActivity, spaceActionRef]);

  const shown = active && inSight;
  useEffect(() => {
    if (shown) void loadActivity();
  }, [shown, loadActivity]);

  return { activity, activityStatus, clearActivity, activityRequestId, loadActivity };
}
