import { useLingui } from "@lingui/react/macro";
import type { PageVisibility } from "@rakazo/contracts";
import { pageOffersRoutine, pageReviewPath } from "@rakazo/contracts";
import { Button } from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MessageSquare } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { usePageStateSaver } from "../../lib/pages/page-state";
import type { PageSession } from "../../lib/pages/pages";
import {
  askPageBot,
  PAGE_PARAM,
  pageAskChat,
  useMedia,
  usePageDocument,
  usePageSession,
  usePageSourceReader,
  useReviewedPageContent,
} from "../../lib/pages/pages";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorCode } from "../../lib/query/user-error";
import { PageAppButton } from "./PageAppButton";
import { PageNotice } from "./PageNotice";
import { PagePeople } from "./PagePeople";
import { PageView } from "./PageView";
import { SharePopover } from "./SharePopover";
import { usePageRoutineAction } from "./use-page-routine-action";

const COARSE = "(pointer: coarse)";
/** A tablet: the page is a sheet over the chat, with the chat's composer docked over it. */
const SHEET = "(pointer: coarse) and (min-width: 900px)";
/** The docked composer's height plus its gap to the screen edge and to what scrolls above it. */
const DOCK_CLEARANCE = 72;

/** The page named in the URL, full screen over the chat with the chat's composer docked. */
export const PageViewHost = memo(function PageViewHost() {
  const [searchParams] = useSearchParams();
  const pageId = searchParams.get(PAGE_PARAM);
  const session = usePageSession();
  // A key per opening so no state outlives it; the closing page keeps its id to animate out.
  const [view, setView] = useState({ pageId, shownId: pageId, opening: pageId ? 1 : 0 });
  if (view.pageId !== pageId) {
    setView({
      pageId,
      shownId: pageId ?? view.shownId,
      opening: pageId ? view.opening + 1 : view.opening,
    });
  }
  return view.shownId && session ? (
    <OpenPage key={view.opening} pageId={pageId} shownId={view.shownId} session={session} />
  ) : null;
});

function OpenPage({
  pageId,
  shownId,
  session,
}: {
  pageId: string | null;
  shownId: string;
  session: PageSession;
}) {
  const compact = useMedia(COARSE);
  const sheet = useMedia(SHEET);
  const { t } = useLingui();
  const navigate = useNavigate();
  const [, setSearchParams] = useSearchParams();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const page = useQuery({
    ...queries.pages.get.queryOptions({ input: { pageId: shownId } }),
    enabled: pageId !== null,
  });
  const savedState = pageId === null ? undefined : page.data?.readerState;
  const content = useReviewedPageContent(shownId, page.data);
  const rpc = useSpaceRpc();
  // Questions still waiting end when the page closes, which happens before it animates out.
  const asking = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    asking.current = controller;
    return () => controller.abort();
  }, [pageId]);
  const askChat =
    pageId !== null &&
    page.data?.abilities.includes("ask") === true &&
    pageAskChat(page.data) !== null;
  const readSource = usePageSourceReader(rpc, pageId === null ? undefined : page.data);
  // Keep the iframe document unchanged while it animates out after browser Back.
  // Loading a new srcdoc during Back can consume the Forward history entry.
  const canRunRoutine = !!page.data && pageOffersRoutine(page.data);
  const routineVersion = canRunRoutine ? page.data?.version : undefined;
  const routineAction = usePageRoutineAction(rpc, pageId, routineVersion);
  const viewer = usePageDocument(
    content,
    sheet ? "background" : "card",
    true,
    DOCK_CLEARANCE,
    false,
    undefined,
    savedState,
    askChat,
    true,
    canRunRoutine,
    routineVersion,
  );
  const [shareOpen, setShareOpen] = useState(false);
  const link = useQuery({
    ...queries.pages.get.queryOptions({ input: { pageId: shownId, link: true } }),
    enabled: pageId !== null && shareOpen,
  });

  function close() {
    session.askShare(null);
    setShareOpen(false);
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.delete(PAGE_PARAM);
      return next;
    });
  }

  // A page that is gone or not yours says so, rather than closing under the user.
  const failed = page.isError && page.data === undefined;
  const code = errorCode(page.error);
  const gone = failed && (code === "NOT_FOUND" || code === "FORBIDDEN");

  // This partial key matches all reads for the page, including the share popover’s link input.
  const reads = [
    queries.pages.get.queryKey({ input: { pageId: shownId } }),
    queries.pages.list.key(),
  ];
  const reconcile = () => {
    void queryClient.invalidateQueries({ queryKey: reads[0] });
  };
  const rename = useSave({
    save: (title: string, rpc) => rpc.pages.rename({ pageId: shownId, title }),
    stale: reads,
    onFailed: reconcile,
  });
  const readerState = usePageStateSaver(
    shownId,
    queries.pages.get.queryKey({ input: { pageId: shownId } }),
  );
  const visibility = useSave({
    save: (visibility: PageVisibility, rpc) =>
      rpc.pages.setVisibility({ pageId: shownId, visibility }),
    stale: [...reads, queries.pageReviews.grants.key()],
    onFailed: reconcile,
  });
  // A failed change may have been saved with only its answer lost: until the page is read again,
  // who can view it is unknown, and either choice is sent, so the link can always be turned off.
  const shownVisibility =
    visibility.error && (page.isError || page.isFetching) ? null : (page.data?.visibility ?? null);

  // Share asked for with this page opens once it has loaded; any other request is dropped.
  const loaded = page.data !== undefined;
  useEffect(() => {
    if (loaded && pageId && session.takeShare(pageId)) setShareOpen(true);
  }, [loaded, pageId, session]);
  const setDockNode = useCallback(
    (node: HTMLDivElement | null) => session.dock.set({ node }),
    [session],
  );
  const data = page.data;
  const open = pageId !== null && (data !== undefined || failed || page.isPending);
  const dockPage = pageId !== null && data ? { id: data.id, title: data.title } : null;
  useEffect(() => {
    session.dock.set({ page: dockPage });
    return () => session.dock.set({ page: null });
  }, [session, dockPage?.id, dockPage?.title]);
  return (
    <PageView
      open={open}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={data?.title ?? ""}
      document={viewer.document}
      returnFocus={session.restoreFocus}
      compact={compact}
      notice={
        gone ? (
          <PageNotice
            title={t`This page isn't available`}
            detail={t`It may have been deleted, or it belongs to someone else.`}
            onClose={close}
          />
        ) : failed || viewer.failed ? (
          <PageNotice
            title={t`This page couldn't load`}
            detail={t`Check your connection and try again.`}
            onRetry={() => {
              if (failed) void page.refetch();
              if (viewer.failed) viewer.retry();
            }}
            onClose={close}
          />
        ) : null
      }
      titleError={
        rename.error
          ? t`Could not rename this page. Try again.`
          : readerState.failed
            ? t`Your changes aren't saved. Check your connection.`
            : null
      }
      onRename={
        rename.pending || !data
          ? undefined
          : (title) => {
              if (pageId) rename.run(title);
            }
      }
      composer={
        <>
          <div ref={setDockNode} />
          {routineAction.dialog}
        </>
      }
      onReply={session.offerReply}
      onAsk={
        data && askChat ? (text) => askPageBot(rpc, data, text, asking.current?.signal) : undefined
      }
      onRunRoutine={pageId && canRunRoutine ? routineAction.prepare : undefined}
      routineVersion={routineVersion}
      onSource={readSource}
      onSaveState={savedState ? readerState.save : undefined}
      share={
        data ? (
          <>
            <PageAppButton page={data} />
            <SharePopover
              compact={compact}
              title={data.title}
              owner={data.owner}
              visibility={shownVisibility}
              shareUrl={
                !link.isError && link.data?.visibility === shownVisibility
                  ? (link.data?.shareUrl ?? null)
                  : null
              }
              open={shareOpen}
              onOpenChange={setShareOpen}
              people={
                shareOpen ? (
                  <PagePeople
                    pageId={shownId}
                    url={
                      link.data?.visibility === "people" && !link.isError
                        ? link.data.shareUrl
                        : null
                    }
                  />
                ) : null
              }
              pending={visibility.pending}
              error={
                visibility.error ? t`Could not change who can view this page. Try again.` : null
              }
              onVisibilityChange={(next) => {
                if (pageId && next !== shownVisibility && !visibility.pending) {
                  visibility.run(next);
                }
              }}
            />
            <Button
              variant="ghost"
              size="icon"
              aria-label={t`Review page`}
              onClick={() => {
                void navigate(pageReviewPath(shownId), { state: { returnToPrevious: true } });
              }}
            >
              <MessageSquare />
            </Button>
          </>
        ) : null
      }
    />
  );
}
