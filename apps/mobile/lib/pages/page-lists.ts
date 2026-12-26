import { createPageLists } from "@rakazo/core";
import { useEffect, useMemo } from "react";
import { captureApiRequestContext, rpc } from "../api/api";
import { pageListTicks } from "../api/api-live";
import {
  currentForeground,
  isForegroundState,
  subscribeAppState,
} from "../platform/app-foreground";

/**
 * The lists of one shown page document, read and changed as the person using this app. Each
 * document (another version, a reload) starts unused: it changes nothing until it is tapped.
 */
export function usePageLists(
  page: { id: string; viewerSpaceId?: string } | undefined,
  document: string | undefined,
) {
  const pageId = page?.id;
  const viewerSpaceId = page?.viewerSpaceId;
  const lists = useMemo(() => {
    if (pageId === undefined || document === undefined) return undefined;
    const context = async () => ({
      requestContext: viewerSpaceId ? await captureApiRequestContext(viewerSpaceId) : undefined,
    });
    return createPageLists({
      draw: async (view) => rpc("pages/map", { ...view, pageId }, await context()),
      read: async (input) => rpc("pages/readCollection", { ...input, pageId }, await context()),
      write: async (input) => rpc("pages/writeCollection", { ...input, pageId }, await context()),
      follow: async (signal) => pageListTicks({ id: pageId, viewerSpaceId }, signal),
      visible: {
        now: () => currentForeground(),
        watch: (listener) => subscribeAppState((state) => listener(isForegroundState(state))),
      },
    });
  }, [pageId, viewerSpaceId, document]);
  useEffect(() => () => lists?.stop(), [lists]);
  return lists;
}
