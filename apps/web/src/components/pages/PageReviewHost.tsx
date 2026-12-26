import { Trans, useLingui } from "@lingui/react/macro";
import type { PageReview, PageSectionAnchor } from "@rakazo/contracts";
import { pageReviewPath } from "@rakazo/contracts";
import type { PageReviewSections, PageSelection } from "@rakazo/core";
import { followStream, pageReviewContent } from "@rakazo/core";
import { unavailablePageReviewText } from "@rakazo/i18n/page-review";
import { Button, Dialog, DialogContent, DialogTitle, Spinner } from "@rakazo/ui-web";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { pageHeader } from "../../lib/pages/page-header";
import { usePageStateSaver } from "../../lib/pages/page-state";
import {
  NARROW,
  PAGE_PARAM,
  setRestored,
  useMedia,
  usePageDocument,
  usePageLists,
  useReviewedPageContent,
} from "../../lib/pages/pages";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { spaceChanged } from "../../lib/query/space-changes";
import { useSpaceRpc } from "../../lib/query/space-rpc";
import { errorCode, errorText } from "../../lib/query/user-error";
import { ConfirmDialog } from "../ConfirmDialog";
import { IconTooltip } from "../IconTooltip";
import { PageNotice } from "./PageNotice";
import { PageCommentsPopover } from "./PageReviewComments";
import { PageView } from "./PageView";

export default function PageReviewHost() {
  const { pageId } = useParams();
  const { state } = useLocation();
  const navigate = useNavigate();
  const queries = useSpaceQueries();
  const subscribe = queries.notifications.subscribe.call;
  useEffect(
    () =>
      followStream(
        (signal) => subscribe(undefined, { signal }),
        (frame) => {
          if (frame.type === "pages") void spaceChanged("pages");
        },
      ),
    [subscribe],
  );
  const onClose = () => {
    if (state?.returnToPrevious === true) void navigate(-1);
    else void navigate(pageId ? "/review" : "/app", { replace: true });
  };
  return pageId ? (
    <ReviewPage
      key={pageId}
      pageId={pageId}
      initialRevision={state?.revision}
      initialDraftId={state?.draftId}
      onClose={onClose}
    />
  ) : (
    <SharedPages onClose={onClose} />
  );
}

function ReviewPage({
  pageId,
  initialRevision,
  initialDraftId,
  onClose,
}: {
  pageId: string;
  initialRevision?: { version: number; anchor?: PageSectionAnchor };
  initialDraftId?: string;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const compact = useMedia("(pointer: coarse)");
  const [revision, setRevision] = useState(initialRevision);
  const version = revision?.version;
  const [comments, setCommentsOpen] = useState<boolean | (PageSelection & { version: number })>(
    false,
  );
  const commentsOpen = Boolean(comments);
  const [draftId, setDraftId] = useState<string | undefined>(initialDraftId);
  const [anchors, setAnchors] = useState<PageReviewSections>();
  const read = queries.pageReviews.get.queryOptions({ input: { pageId, version } });
  const review = useQuery({ ...read, refetchOnMount: "always", refetchOnWindowFocus: "always" });
  const unavailable = errorCode(review.error) === "NOT_FOUND";
  const page = review.isError ? undefined : review.data;
  const draft = useQuery({
    ...queries.pageReviews.draft.queryOptions({ input: { pageId, requestId: draftId ?? "" } }),
    enabled: Boolean(page?.owner && draftId),
    gcTime: 0,
  });
  const { shown, sections } = pageReviewContent({
    page,
    showingDraft: Boolean(draftId),
    draft: draft.isError ? undefined : draft.data,
    reported: anchors,
  });
  const readerState = draftId ? undefined : page?.readerState;
  const lists = usePageLists(useSpaceRpc(), shown && { id: pageId, version: shown.version });
  const preview = usePageDocument(
    useReviewedPageContent(pageId, shown),
    "card",
    false,
    { top: pageHeader(compact).height },
    draftId ? false : page?.version === page?.currentVersion ? true : "readonly",
    revision?.anchor,
    readerState,
    false,
    false,
    false,
    undefined,
    true,
  );
  const stateSaver = usePageStateSaver(pageId, read.queryKey);
  const publish = useSave({
    save: (requestId: string, rpc) => rpc.pageReviews.publish({ pageId, requestId }),
    stale: [
      queries.pageReviews.get.key(),
      queries.pageReviews.comments.key(),
      queries.pages.get.key(),
    ],
    onSaved: () => {
      setDraftId(undefined);
      setRevision(undefined);
      setCommentsOpen(true);
    },
  });

  return (
    <PageView
      open
      compact={compact}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={page?.title ?? ""}
      document={preview.document}
      lists={lists}
      onSaveState={readerState ? stateSaver.save : undefined}
      onComment={
        page && !draftId && page.version === page.currentVersion
          ? (selection) => setCommentsOpen({ ...selection, version: page.version })
          : undefined
      }
      onSections={
        page && !draftId ? (sections) => setAnchors({ version: page.version, sections }) : undefined
      }
      share={
        page ? (
          draftId ? (
            <>
              <BackButton
                label={t`Back to comments`}
                onClick={() => {
                  setDraftId(undefined);
                  setCommentsOpen(true);
                }}
                disabled={publish.pending}
              />
              <Button
                size="lg"
                className="rounded-full"
                onClick={() => publish.run(draftId)}
                disabled={publish.pending || !shown}
              >
                <Trans>Publish revision</Trans>
              </Button>
            </>
          ) : (
            <ReviewControls
              page={page}
              selection={
                typeof comments === "object" && comments.version === page.version
                  ? comments
                  : undefined
              }
              open={commentsOpen}
              setOpen={setCommentsOpen}
              sections={sections}
              onVersion={(version, anchor) => {
                setAnchors(undefined);
                setRevision(version !== undefined && anchor ? { version, anchor } : undefined);
              }}
              onDraft={setDraftId}
            />
          )
        ) : null
      }
      notice={
        review.isError ? (
          <PageNotice
            title={unavailable ? t`This page isn't available` : t`This page couldn't load`}
            detail={unavailable ? unavailablePageReviewText() : errorText(review.error)}
            onRetry={unavailable ? undefined : () => void review.refetch()}
            onClose={onClose}
            closeLabel={t`Back`}
          />
        ) : draft.isError && draftId ? (
          <PageNotice
            title={t`This draft isn't available`}
            detail={errorText(draft.error)}
            onClose={() => setDraftId(undefined)}
          />
        ) : preview.failed ? (
          <PageNotice
            title={t`This page couldn't load`}
            detail={t`Check your connection and try again.`}
            onRetry={preview.retry}
            onClose={onClose}
          />
        ) : null
      }
      titleError={
        draftId && publish.input === draftId && publish.error
          ? errorText(publish.error)
          : stateSaver.failed && readerState
            ? t`Your changes aren't saved. Check your connection.`
            : null
      }
    />
  );
}

function ReviewControls({
  selection,
  page,
  open,
  setOpen,
  sections,
  onVersion,
  onDraft,
}: {
  page: PageReview;
  open: boolean;
  selection?: PageSelection;
  setOpen: (open: boolean) => void;
  sections: PageSectionAnchor[];
  onVersion: (next?: number, anchor?: PageSectionAnchor) => void;
  onDraft: (id: string) => void;
}) {
  const { t } = useLingui();
  return (
    <>
      {page.version !== page.currentVersion ? (
        <>
          <BackButton label={t`Back to latest`} onClick={() => onVersion()} />
          {page.owner ? <RestoreVersion page={page} /> : null}
        </>
      ) : null}
      <PageCommentsPopover
        selection={selection}
        open={open}
        onOpenChange={setOpen}
        page={page}
        sections={sections}
        onRevision={(version, section) => {
          setOpen(false);
          onVersion(version, section);
        }}
        onDraft={(id) => {
          setOpen(false);
          onDraft(id);
        }}
      />
    </>
  );
}

/** Leaves an earlier version or a draft; an icon where the words would crowd out the title. */
function BackButton({
  label,
  onClick,
  disabled,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  if (!useMedia(NARROW))
    return (
      <Button variant="floating" size="lg" onClick={onClick} disabled={disabled}>
        {label}
      </Button>
    );
  return (
    <IconTooltip label={label}>
      <Button
        variant="floating"
        size="icon-lg"
        aria-label={label}
        onClick={onClick}
        disabled={disabled}
      >
        <ArrowLeft className="size-4" strokeWidth={1.75} />
      </Button>
    </IconTooltip>
  );
}

function RestoreVersion({ page }: { page: PageReview }) {
  const queries = useSpaceQueries();
  const navigate = useNavigate();
  const { state } = useLocation();
  const [confirming, setConfirming] = useState(false);
  const restore = useSave({
    save: (version: number, rpc) => rpc.pages.restoreVersion({ pageId: page.id, version }),
    stale: [queries.pages.get.key()],
    onSaved: ({ savedAt }) => {
      setRestored({ pageId: page.id, savedAt });
      // Back to the open page, or to it for the first time from a review link.
      if (state?.returnToPrevious === true) void navigate(-1);
      else void navigate(`/app?${PAGE_PARAM}=${encodeURIComponent(page.id)}`, { replace: true });
    },
  });
  return (
    <>
      <Button
        size="lg"
        className="rounded-full"
        onClick={() => {
          restore.reset();
          setConfirming(true);
        }}
      >
        <Trans>Restore</Trans>
      </Button>
      <ConfirmDialog
        open={confirming}
        onCancel={() => setConfirming(false)}
        busy={restore.pending}
        variant="default"
        title={<Trans>Restore this version?</Trans>}
        description={<Trans>Newer versions stay in version history.</Trans>}
        error={restore.error ? errorText(restore.error) : null}
        confirmLabel={<Trans>Restore</Trans>}
        onConfirm={() => restore.run(page.version)}
      />
    </>
  );
}

function SharedPages({ onClose }: { onClose: () => void }) {
  const queries = useSpaceQueries();
  const pages = useInfiniteQuery({
    ...queries.pageReviews.list.infiniteOptions({
      input: (cursor: string | null) => (cursor ? { cursor } : {}),
      initialPageParam: null as string | null,
      getNextPageParam: (page) => page.nextCursor,
    }),
    refetchOnMount: "always",
  });
  const items = pages.isError ? [] : (pages.data?.pages.flatMap(({ items }) => items) ?? []);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogTitle>
          <Trans>Pages shared with you</Trans>
        </DialogTitle>
        {pages.isError ? (
          <div className="flex flex-col items-start gap-2">
            <p role="alert">{errorText(pages.error)}</p>
            <Button
              variant="outline"
              disabled={pages.isFetching}
              onClick={() => void pages.refetch()}
            >
              <Trans>Try again</Trans>
            </Button>
          </div>
        ) : pages.isPending ? (
          <Spinner />
        ) : items.length === 0 ? (
          <p>
            <Trans>No pages shared with you yet.</Trans>
          </p>
        ) : (
          <ul className="max-h-[55dvh] overflow-y-auto">
            {items.map((item) => (
              <li key={item.id}>
                <Link
                  className="block truncate rounded-md p-2 hover:bg-accent"
                  to={pageReviewPath(item.id)}
                  state={{ returnToPrevious: true }}
                >
                  {item.title}
                </Link>
              </li>
            ))}
          </ul>
        )}
        {!pages.isError && pages.hasNextPage ? (
          <Button
            variant="outline"
            disabled={pages.isFetching}
            onClick={() => void pages.fetchNextPage({ cancelRefetch: false })}
          >
            <Trans>Show more</Trans>
          </Button>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
