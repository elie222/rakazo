import { chooseSpaceId } from "@rakazo/core";
import { useEffect, useState } from "react";
import { selectedSpaceId } from "../api/api";
import { rpcQuery } from "../query/query";
import { useScreenQuery } from "../query/screen-query";

const NO_SPACES: never[] = [];

/** Keep an explicit destination until the user chooses a different Space. */
export function useCreationSpace(target?: string) {
  const spacesRead = useScreenQuery(rpcQuery("spaces/list", undefined, target));
  const spaces = spacesRead.data?.spaces ?? NO_SPACES;
  const [spaceId, setSpaceId] = useState(() => target ?? selectedSpaceId() ?? undefined);
  const targetMissing = Boolean(target && !spaces.some((space) => space.id === spaceId));
  const spacesReady = !targetMissing && (spacesRead.data !== undefined || spacesRead.isError);
  useEffect(() => {
    if (target) return;
    const available = spacesRead.data?.spaces ?? [];
    if (available.length === 0) return;
    setSpaceId((current) => chooseSpaceId(current, available, spacesRead.data?.current.id));
  }, [spacesRead.data, target]);
  return { spaces, spaceId, setSpaceId, spacesReady, targetMissing, loading: spacesRead.isLoading };
}
