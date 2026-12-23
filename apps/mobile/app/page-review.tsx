import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { PageSectionAnchor } from "@rakazo/contracts";
import type { PageReviewSections } from "@rakazo/core";
import {
  pageReviewContent,
  pageReviewSections,
  pageSelectionRequest,
  pageStateRequest,
} from "@rakazo/core";
import { unavailablePageReviewText } from "@rakazo/i18n/page-review";
import { queryOptions } from "@tanstack/react-query";
import { useLocalSearchParams } from "expo-router";
import { useRef, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { SandboxedHtmlPreview } from "../components/media/sandboxed-html-preview";
import { SettingsGroup, SettingsRow } from "../components/settings/settings-group";
import { currentApiBase } from "../lib/api/api";
import { errorText } from "../lib/api/user-error";
import { useMobileTokens, useResolvedAppearance } from "../lib/native/native";
import { usePageLists } from "../lib/pages/page-lists";
import { PageLoadFailure } from "../lib/pages/page-load-failure";
import { PageReviewComments } from "../lib/pages/page-review-comments";
import { usePageReviewSignals } from "../lib/pages/page-review-reads";
import { usePageStateSaver } from "../lib/pages/page-state";
import { useHistoryHeader, usePageVersionHistory } from "../lib/pages/page-version-history";
import { pageActionAllowed, pageDocument, pageMessage, takePageComment } from "../lib/pages/pages";
import { usePageTap } from "../lib/pages/use-page-tap";
import { targetRpcQuery, useSave } from "../lib/query/query";
import { useScreenQuery } from "../lib/query/screen-query";
import { ACCOUNT_SETTINGS } from "../lib/query/settings-target";

export default function PageReviewScreen() {
  const { pageId } = useLocalSearchParams<{ pageId: string }>();
  return <Review key={pageId} pageId={pageId} />;
}

function Review({ pageId }: { pageId: string }) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const theme = useResolvedAppearance();
  const [revision, setRevision] = useState<{ version: number; anchor?: PageSectionAnchor }>();
  const version = revision?.version;
  const { tappedAt, touchHandlers } = usePageTap();
  const [comment, setComment] = useState(() => takePageComment(pageId));
  const [showComments, setShowComments] = useState(Boolean(comment));
  const [draftId, setDraftId] = useState<string>();
  const [anchors, setAnchors] = useState<PageReviewSections>();
  const read = targetRpcQuery(ACCOUNT_SETTINGS, "pageReviews/get", { pageId, version });
  const review = useScreenQuery(read);
  const page = review.isError ? undefined : review.data;
  const draft = useScreenQuery(
    targetRpcQuery(ACCOUNT_SETTINGS, "pageReviews/draft", { pageId, requestId: draftId ?? "" }),
    { enabled: Boolean(page?.owner && draftId) },
  );
  const { shown, sections } = pageReviewContent({
    page,
    showingDraft: Boolean(draftId),
    draft: draft.isError ? undefined : draft.data,
    reported: anchors,
  });
  const readerState = draftId ? undefined : page?.readerState;
  const savedState = useRef(readerState);
  savedState.current = readerState;
  const stateSaver = usePageStateSaver(pageId, {
    target: ACCOUNT_SETTINGS,
    read: read.queryKey,
  });
  const apiBase = currentApiBase();
  const runtimeError = t`This page couldn't be shown.`;
  const document = useScreenQuery(
    {
      queryKey: queryOptions<string>({
        queryKey: [
          ...read.queryKey,
          "document",
          apiBase,
          shown,
          theme,
          !draftId,
          page?.currentVersion,
          runtimeError,
          revision?.anchor,
        ],
      }).queryKey,
      gcTime: 0,
      queryFn: () =>
        pageDocument(apiBase, { ...shown!, pageId }, theme, runtimeError, {
          review: !draftId,
          commentLabel: !draftId && page?.version === page?.currentVersion ? t`Comment` : undefined,
          reviewAnchor: revision?.anchor?.section,
          reviewAnchorOccurrence: revision?.anchor?.sectionOccurrence,
          state: savedState.current,
          lists: true,
        }),
    },
    { enabled: shown !== undefined },
  );
  const lists = usePageLists(page && { id: pageId }, document.data);
  usePageReviewSignals();
  const publish = useSave({
    target: ACCOUNT_SETTINGS,
    save: (requestId: string, send) => send("pageReviews/publish", { pageId, requestId }),
    stale: [
      read.queryKey,
      targetRpcQuery(ACCOUNT_SETTINGS, "pageReviews/comments", { pageId }).queryKey,
    ],
    onSaved: () => {
      setDraftId(undefined);
      setRevision(undefined);
      setShowComments(true);
    },
  });
  const backToLatest = () => {
    setRevision(undefined);
    setShowComments(false);
  };
  const backToComments = () => {
    publish.reset();
    setDraftId(undefined);
    setShowComments(true);
  };
  const history = usePageVersionHistory({
    page: draftId ? undefined : page,
    onSelect: (version) => {
      setShowComments(false);
      setRevision({ version });
    },
    onRestored: () => setRevision(undefined),
  });
  useHistoryHeader(history.menu, {
    title: draftId ? t`Draft revision` : showComments ? t`Comments` : page?.title,
    action: !page
      ? revision
        ? { label: t`Back to latest`, onPress: backToLatest, prominence: "secondary" }
        : null
      : draftId
        ? draft.isError
          ? {
              label: t`Back to comments`,
              onPress: backToComments,
              disabled: publish.pending,
            }
          : {
              label: t`Publish revision`,
              busy: publish.pending,
              disabled: !document.data,
              onPress: () => publish.run(draftId),
            }
        : {
            label: showComments ? t`View page` : t`Comments`,
            prominence: "secondary",
            onPress: () => {
              setComment(undefined);
              setShowComments(!showComments);
            },
          },
  });
  if (!page || (draftId && draft.isError)) {
    const error = review.error ?? draft.error;
    return (
      <View style={styles.center}>
        {error ? (
          <PageLoadFailure
            error={error}
            fallback={t`Could not load this page.`}
            gone={review.isError ? unavailablePageReviewText() : t`This page isn't available`}
            onRetry={() => void (draftId ? draft : review).refetch()}
          />
        ) : (
          <ActivityIndicator color={tokens.mutedForeground} />
        )}
      </View>
    );
  }
  const publishError = draftId && publish.input === draftId ? publish.error : null;
  const problem = publishError ?? document.error;
  return (
    <View style={[styles.screen, { backgroundColor: tokens.background }]}>
      <View
        style={showComments ? [StyleSheet.absoluteFill, styles.hiddenViewer] : styles.screen}
        {...touchHandlers}
        pointerEvents={showComments ? "none" : "auto"}
        accessibilityElementsHidden={showComments}
        importantForAccessibility={showComments ? "no-hide-descendants" : "auto"}
      >
        {draftId ? (
          <SettingsGroup>
            <SettingsRow
              title={t`Back to comments`}
              disabled={publish.pending}
              onPress={backToComments}
            />
          </SettingsGroup>
        ) : null}
        {problem ? (
          <Text accessibilityRole="alert" style={[styles.banner, { color: tokens.destructive }]}>
            {errorText(problem)}
          </Text>
        ) : null}
        {!problem && stateSaver.failed && readerState ? (
          <Text accessibilityRole="alert" style={[styles.banner, { color: tokens.destructive }]}>
            {t`Your changes aren't saved. Check your connection.`}
          </Text>
        ) : null}
        {history.notice ? (
          <Text
            accessibilityLiveRegion="polite"
            style={[styles.banner, { color: tokens.mutedForeground }]}
          >
            {history.notice}
          </Text>
        ) : null}
        {page.version !== page.currentVersion && !draftId ? (
          <>
            <Text
              style={[styles.banner, { color: tokens.mutedForeground }]}
            >{t`Revision ${ph({ version: page.version })}`}</Text>
            {page.owner ? (
              <SettingsGroup>
                <SettingsRow
                  title={t`Restore`}
                  disabled={history.restoring}
                  onPress={history.confirmRestore}
                />
                <SettingsRow title={t`Back to latest`} onPress={backToLatest} />
              </SettingsGroup>
            ) : null}
          </>
        ) : null}
        {document.data && shown !== undefined ? (
          <SandboxedHtmlPreview
            html={document.data}
            background={tokens.background}
            onMessage={
              draftId
                ? (raw, answer) => {
                    lists?.receive(pageMessage(raw), tappedAt.current !== null, answer);
                  }
                : (raw, answer) => {
                    const message = pageMessage(raw);
                    if (lists?.receive(message, tappedAt.current !== null, answer)) return;
                    const selection = pageSelectionRequest(message);
                    if (
                      selection &&
                      !showComments &&
                      page.version === page.currentVersion &&
                      pageActionAllowed(tappedAt.current, Date.now())
                    ) {
                      tappedAt.current = null;
                      setComment({ pageId, version: page.version, selection });
                      setShowComments(true);
                    }
                    const values = readerState ? pageStateRequest(message) : null;
                    if (values) stateSaver.save(values);
                    const sections = pageReviewSections(message);
                    if (sections) setAnchors({ version: page.version, sections });
                  }
            }
          />
        ) : !document.isError ? (
          <ActivityIndicator color={tokens.mutedForeground} />
        ) : null}
      </View>
      {showComments ? (
        <PageReviewComments
          key={page.version}
          page={page}
          selection={comment?.version === page.version ? comment.selection : undefined}
          sections={sections}
          onRevision={(version, anchor) => {
            setComment(undefined);
            setRevision({ version, anchor });
            setShowComments(false);
          }}
          onLatest={backToLatest}
          onDraft={(id) => {
            setComment(undefined);
            publish.reset();
            setDraftId(id);
            setShowComments(false);
          }}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  hiddenViewer: { opacity: 0 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24 },
  banner: { padding: 12, textAlign: "center" },
});
