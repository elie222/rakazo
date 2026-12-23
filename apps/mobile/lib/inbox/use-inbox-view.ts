import { inboxView } from "@rakazo/core";
import { useEffect, useMemo } from "react";
import { setSearchInbox } from "../search/search-inbox";
import type { InboxSpace } from "./inbox-spaces";

/** Search and open chat titles use the whole roster. Only the inbox list follows the filter. */
export function useInboxView(spaces: InboxSpace[], loaded: boolean, filter: string | null) {
  useEffect(() => {
    if (loaded) setSearchInbox(spaces);
  }, [spaces, loaded]);
  return useMemo(() => inboxView(spaces, filter), [spaces, filter]);
}
