import { PAGE_PRIVATE_ERROR_CODE } from "@rakazo/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { PageBlock } from "../../lib/pages/page-cards";
import {
  useOpenPage,
  usePageDocument,
  usePagePreviewLists,
  useReviewedPageContent,
} from "../../lib/pages/pages";
import { useSpaceQueries } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorCode } from "../../lib/query/user-error";
import { PageCard } from "./PageCard";

/**
 * A page saved in this chat. The newest card for a page draws its current version and title;
 * an older one keeps the version it was saved with and opens the latest.
 */
export function PageBlockCard({
  block,
  updated,
  onOpen,
}: {
  block: PageBlock;
  updated: boolean;
  onOpen?: () => void;
}) {
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const openPage = useOpenPage();
  const current = useQuery(queries.pages.get.queryOptions({ input: { pageId: block.pageId } }));
  const saved = useQuery({
    ...queries.pages.get.queryOptions({ input: { pageId: block.pageId, version: block.version } }),
    enabled: updated,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const currentVersion = current.data?.currentVersion;
  // A version saved after this page was read refreshes it, here and in the open page.
  useEffect(() => {
    if (!updated && currentVersion !== undefined && currentVersion < block.version) {
      void queryClient.invalidateQueries({
        queryKey: queries.pages.get.queryKey({ input: { pageId: block.pageId } }),
        exact: true,
      });
    }
  }, [updated, currentVersion, block.version, block.pageId, queries, queryClient]);
  // A version saved before the page was shared is unreadable; show the shared latest instead.
  const shown = updated
    ? (saved.data ?? (errorCode(saved.error) === "NOT_FOUND" ? current.data : undefined))
    : current.data;
  const lists = usePagePreviewLists(useSpaceRpc(), block.pageId);
  const viewer = usePageDocument(
    useReviewedPageContent(block.pageId, shown),
    "card",
    false,
    {},
    false,
    undefined,
    undefined,
    false,
    false,
    false,
    undefined,
    true,
  );
  const code = errorCode(current.error);
  const unavailable =
    code === PAGE_PRIVATE_ERROR_CODE ? "private" : code === "NOT_FOUND" ? "deleted" : undefined;
  const unread = shown === undefined && (updated ? saved.isError : current.isError);
  return (
    <PageCard
      title={current.data?.title ?? block.title}
      document={unavailable ? null : viewer.document}
      failed={viewer.failed || (unread && !unavailable)}
      lists={lists}
      unavailable={unavailable}
      updated={updated}
      updatedAt={current.data?.updatedAt}
      visibility={current.data?.visibility}
      spaceWide={current.data?.spaceWide}
      onOpen={
        unavailable
          ? undefined
          : () => {
              onOpen?.();
              openPage(block.pageId);
            }
      }
    />
  );
}
