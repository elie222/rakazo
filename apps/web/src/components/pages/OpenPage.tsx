import { useLingui } from "@lingui/react/macro";
import type { PageAccessLevel, PageSectionAnchor, PageVisibility } from "@rakazo/contracts";
import { PAGE_PRIVATE_ERROR_CODE, pageOffersRoutine, pageReviewPath } from "@rakazo/contracts";
import type { PageSelection } from "@rakazo/core";
import { pageReviewContent } from "@rakazo/core";
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Pin } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { pageHeader } from "../../lib/pages/page-header";
import { usePageStateSaver } from "../../lib/pages/page-state";
import type { PageSession } from "../../lib/pages/pages";
import {
  askPageBot,
  PAGE_PARAM,
  pageAskChat,
  useMedia,
  usePageDocument,
  usePageLists,
  usePageSourceReader,
  useReviewedPageContent,
} from "../../lib/pages/pages";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorCode } from "../../lib/query/user-error";
import { PageAppButton } from "./PageAppButton";
import { PageNotice } from "./PageNotice";
import { PagePeople } from "./PagePeople";
import { PageCommentsPopover } from "./PageReviewComments";
import { PageView } from "./PageView";
import { SharePopover } from "./SharePopover";
import { usePageRoutineAction } from "./use-page-routine-action";

const COARSE = "(pointer: coarse)";
/** A tablet: the page is a sheet over the chat, with the chat's composer docked over it. */
const SHEET = "(pointer: coarse) and (min-width: 900px)";
/** The docked composer's height plus its gap to the screen edge and to what scrolls above it. */
const DOCK_CLEARANCE = 72;

export default function OpenPage({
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
  const data = page.data;
  const code = errorCode(page.error);
  // A revoked or deleted page leaves the screen at once, even when cached data exists.
  const isPrivate = page.isError && code === PAGE_PRIVATE_ERROR_CODE;
  const gone = page.isError && code === "NOT_FOUND";
  const revoked = isPrivate || gone;
  const visible = revoked ? undefined : data;
  const isOwner = visible !== undefined && visible.isOwner !== false;
  const askChat =
    pageId !== null &&
    isOwner &&
    visible.abilities.includes("ask") === true &&
    pageAskChat(visible) !== null;
  const readSource = usePageSourceReader(rpc, pageId === null ? undefined : visible);
  const lists = usePageLists(rpc, pageId === null ? undefined : visible);
  // Keep the iframe document unchanged while it animates out after browser Back.
  // Loading a new srcdoc during Back can consume the Forward history entry.
  const canRunRoutine = isOwner && pageOffersRoutine(visible);
  const routineVersion = canRunRoutine ? visible.version : undefined;
  const routineAction = usePageRoutineAction(rpc, pageId, routineVersion);
  const [reviewAnchor, setReviewAnchor] = useState<PageSectionAnchor>();
  const viewer = usePageDocument(
    content,
    sheet ? "background" : "card",
    isOwner,
    { top: pageHeader(compact).height, bottom: isOwner ? DOCK_CLEARANCE : 0 },
    true,
    reviewAnchor,
    savedState,
    askChat,
    true,
    canRunRoutine,
    routineVersion,
    true,
  );
  const [shareOpen, setShareOpen] = useState(false);
  const [comments, setCommentsOpen] = useState<boolean | (PageSelection & { version: number })>(
    false,
  );
  const commentsOpen = Boolean(comments);
  const [anchors, setAnchors] = useState<{
    document: string | null;
    version: number;
    sections: PageSectionAnchor[];
  }>();
  const link = useQuery({
    ...queries.pages.get.queryOptions({ input: { pageId: shownId, link: true } }),
    enabled: pageId !== null && shareOpen && isOwner,
  });
  const review = useQuery({
    ...queries.pageReviews.get.queryOptions({ input: { pageId: shownId } }),
    enabled: pageId !== null && commentsOpen,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
  });

  function close() {
    session.askShare(null);
    setShareOpen(false);
    setCommentsOpen(false);
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.delete(PAGE_PARAM);
      return next;
    });
  }

  // A page that is gone or not yours says so, rather than closing under the user.
  const failed = page.isError && page.data === undefined;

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
  const pin = useSave({
    save: (input: { destination: "chat" | "sidebar"; pinned: boolean }, rpc) =>
      rpc.pages.pin({ pageId: shownId, ...input }),
    stale: [...reads, queries.pins.list.key(), queries.pages.chatPins.key()],
    failed: t`Could not update pin`,
    onFailed: reconcile,
  });
  const readerState = usePageStateSaver(
    shownId,
    queries.pages.get.queryKey({ input: { pageId: shownId } }),
  );
  const visibility = useSave({
    save: (input: { visibility: PageVisibility; spaceAccess?: PageAccessLevel }, rpc) =>
      rpc.pages.setVisibility({ pageId: shownId, ...input }),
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
    if (loaded && pageId && session.takeShare(pageId) && isOwner) setShareOpen(true);
  }, [loaded, pageId, session, isOwner]);
  const setDockNode = useCallback(
    (node: HTMLDivElement | null) => session.dock.set({ node }),
    [session],
  );
  const open = pageId !== null && (data !== undefined || failed || page.isPending);
  const dockPage = pageId !== null && isOwner ? { id: visible.id, title: visible.title } : null;
  useEffect(() => {
    session.dock.set({ page: dockPage });
    return () => session.dock.set({ page: null });
  }, [session, dockPage?.id, dockPage?.title]);
  const reviewPage = review.isError ? undefined : review.data;
  const { sections } = pageReviewContent({
    page: reviewPage,
    showingDraft: false,
    reported: anchors && anchors.document === viewer.document ? anchors : undefined,
  });
  const pinned = visible?.pinned || visible?.chatPinned;
  return (
    <PageView
      open={open}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={visible?.title ?? ""}
      document={revoked ? null : viewer.document}
      returnFocus={session.restoreFocus}
      compact={compact}
      notice={
        isPrivate ? (
          <PageNotice
            title={t`This page isn't shared with you`}
            detail={t`Ask its owner to share it with you.`}
            onClose={close}
          />
        ) : gone ? (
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
        !isOwner || rename.pending
          ? undefined
          : (title) => {
              if (pageId) rename.run(title);
            }
      }
      composer={
        isOwner ? (
          <>
            <div ref={setDockNode} />
            {routineAction.dialog}
          </>
        ) : undefined
      }
      onReply={isOwner ? session.offerReply : undefined}
      onAsk={
        isOwner && askChat
          ? (text) => askPageBot(rpc, visible, text, asking.current?.signal)
          : undefined
      }
      onRunRoutine={isOwner && pageId && canRunRoutine ? routineAction.prepare : undefined}
      routineVersion={routineVersion}
      onSource={readSource}
      lists={lists}
      onComment={
        visible && pageId
          ? (selection) => {
              if (!isOwner || !session.offerCitation(selection))
                setCommentsOpen({ ...selection, version: visible.version });
            }
          : undefined
      }
      onSections={
        visible
          ? (next) =>
              setAnchors({ document: viewer.document, version: visible.version, sections: next })
          : undefined
      }
      onSaveState={savedState && !revoked ? readerState.save : undefined}
      share={
        visible ? (
          <>
            {isOwner ? (
              <>
                <PageAppButton page={visible} />
                <DropdownMenu>
                  <DropdownMenuTrigger
                    aria-label={t`Pin page`}
                    render={<Button variant="floating" size="icon-lg" />}
                  >
                    <Pin className={pinned ? "size-4 fill-current" : "size-4"} strokeWidth={1.75} />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" sideOffset={8}>
                    {visible.botId || visible.groupId ? (
                      <DropdownMenuCheckboxItem
                        checked={!!visible.chatPinned}
                        disabled={pin.pending}
                        closeOnClick={false}
                        onCheckedChange={(checked) =>
                          pin.run({ destination: "chat", pinned: checked })
                        }
                      >
                        {t`In chat`}
                      </DropdownMenuCheckboxItem>
                    ) : null}
                    <DropdownMenuCheckboxItem
                      checked={visible.pinned}
                      disabled={pin.pending}
                      closeOnClick={false}
                      onCheckedChange={(checked) =>
                        pin.run({ destination: "sidebar", pinned: checked })
                      }
                    >
                      {t`In sidebar`}
                    </DropdownMenuCheckboxItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <SharePopover
                  compact={compact}
                  title={visible.title}
                  owner={visible.owner}
                  visibility={shownVisibility}
                  sharing={link.isError ? undefined : link.data?.sharing}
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
                        editable={link.data?.sharing?.editable === true}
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
                  onVisibilityChange={(next, spaceAccess) => {
                    if (pageId && !visibility.pending)
                      visibility.run({ visibility: next, spaceAccess });
                  }}
                />
              </>
            ) : null}
            <PageCommentsPopover
              selection={
                typeof comments === "object" && comments.version === reviewPage?.version
                  ? comments
                  : undefined
              }
              open={commentsOpen}
              onOpenChange={setCommentsOpen}
              page={reviewPage}
              error={review.isError}
              sections={sections}
              onRevision={(version, anchor) => {
                setCommentsOpen(false);
                if (version === visible.version) {
                  setReviewAnchor({ ...anchor });
                  return;
                }
                void navigate(pageReviewPath(shownId), {
                  state: { returnToPrevious: true, revision: { version, anchor } },
                });
              }}
              onDraft={(draftId) => {
                setCommentsOpen(false);
                void navigate(pageReviewPath(shownId), {
                  state: { returnToPrevious: true, draftId },
                });
              }}
            />
          </>
        ) : null
      }
    />
  );
}
