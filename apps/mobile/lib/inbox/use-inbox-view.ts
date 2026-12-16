import { inboxView } from "@rakazo/core";
import { useEffect, useMemo, useState } from "react";
import { setSearchInbox } from "../search/search-inbox";
import { retainInboxValue } from "./inbox-retention";
import type { InboxSpace } from "./inbox-spaces";

/** Search and open chat titles use the whole roster. Only the inbox list follows the filter. */
export function useInboxView(spaces: InboxSpace[], loaded: boolean, filter: string | null) {
  useEffect(() => {
    if (loaded) setSearchInbox(spaces);
  }, [spaces, loaded]);
  return useMemo(() => inboxView(spaces, filter), [spaces, filter]);
}

/** Keeps each Space's sections while they are unchanged. */
export function useInboxSpaceSections(spaces: readonly InboxSpace[]) {
  const [keptSections, setKeptSections] = useState<Pick<InboxSpace, "id" | "botSections">[]>([]);
  const spaceSections = retainInboxValue(
    keptSections,
    spaces.map(({ id, botSections }) => ({ id, botSections })),
  );
  if (spaceSections !== keptSections) setKeptSections(spaceSections);
  return spaceSections;
}
