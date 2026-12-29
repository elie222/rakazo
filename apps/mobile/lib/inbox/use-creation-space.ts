import { chooseSpaceId } from "@rakazo/core";
import { useEffect, useMemo, useState } from "react";
import { selectedSpaceId } from "../api/api";
import { rpcQuery } from "../query/query";
import { useScreenQuery } from "../query/screen-query";

const NO_SPACES: never[] = [];

/** Keep an explicit destination until the user chooses a different Space. */
export function useCreationSpace(target?: string) {
  const spacesRead = useScreenQuery(rpcQuery("spaces/list", undefined, target));
  const roster = spacesRead.data?.spaces ?? NO_SPACES;
  const spaces = useMemo(() => roster.filter((space) => !space.paused), [roster]);
  const [picked, setSpaceId] = useState<string>();
  const [fallback, setFallback] = useState(() => selectedSpaceId() ?? undefined);
  const destination = picked ?? target;
  const spaceId = destination ?? fallback;
  const targetMissing = Boolean(
    destination
      ? !spaces.some((space) => space.id === destination)
      : roster.some((space) => space.id === spaceId && space.paused),
  );
  const spacesReady = !targetMissing && (spacesRead.data !== undefined || spacesRead.isError);
  useEffect(() => {
    if (destination) return;
    const available = spacesRead.data?.spaces ?? [];
    if (available.length === 0) return;
    setFallback((current) => chooseSpaceId(current, available, spacesRead.data?.current.id));
  }, [spacesRead.data, destination]);
  return { spaces, spaceId, setSpaceId, spacesReady, targetMissing, loading: spacesRead.isLoading };
}
