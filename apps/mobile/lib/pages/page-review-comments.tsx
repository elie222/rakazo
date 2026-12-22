import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { CommentAction } from "@rakazo/chat-ui/page-comment";
import { usePageComment } from "@rakazo/chat-ui/page-comment";
import type { PageComment, PageReview, PageSectionAnchor } from "@rakazo/contracts";
import type { PageSelection } from "@rakazo/core";
import { pageCommentActions } from "@rakazo/core";
import { pageCommentStatusLabel } from "@rakazo/i18n/page-review";
import { useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import {
  SettingsGroup,
  SettingsInputRow,
  SettingsRow,
} from "../../components/settings/settings-group";
import { MenuPicker } from "../../components/ui/menu-picker";
import { errorText } from "../api/user-error";
import { useDateLocale } from "../i18n/i18n";
import { useMobileTokens } from "../native/native";
import { targetRpcQuery, useSave } from "../query/query";
import { useScreenQuery } from "../query/screen-query";
import { ACCOUNT_SETTINGS } from "../query/settings-target";

export function PageReviewComments({
  page,
  selection,
  sections,
  onRevision,
  onLatest,
  onDraft,
}: {
  page: PageReview;
  selection?: PageSelection;
  sections: PageSectionAnchor[];
  onRevision: (version: number, anchor: PageSectionAnchor) => void;
  onLatest: () => void;
  onDraft: (commentId: string) => void;
}) {
  const { t } = useLingui();
  const dateLocale = useDateLocale();
  const tokens = useMobileTokens();
  const [cursor, setCursor] = useState<string>();
  const draft = usePageComment(page.version, sections, selection);
  const pageId = page.id;
  const read = targetRpcQuery(ACCOUNT_SETTINGS, "pageReviews/comments", { pageId, cursor });
  const comments = useScreenQuery(read);
  const save = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (action: CommentAction, send) => {
      if (action.kind === "ask")
        return send("pageReviews/askRevision", {
          pageId,
          commentId: action.id,
          retryOf: action.retryOf,
        });
      if (action.kind === "resolve")
        return send("pageReviews/resolve", {
          pageId,
          commentId: action.id,
          resolved: action.resolved,
        });
      await send("pageReviews/comment", {
        pageId,
        submissionId: action.submissionId,
        body: action.body,
        section: action.section,
        sectionOccurrence: action.sectionOccurrence,
        version: action.version,
      });
    },
    // Match every cursor for this page, including the newest comments shown after posting.
    stale: [targetRpcQuery(ACCOUNT_SETTINGS, "pageReviews/comments", { pageId }).queryKey],
    onSaved: (_, action) => {
      if (action.kind === "add") {
        draft.posted();
        setCursor(undefined);
      }
    },
  });
  const current = page.currentVersion === page.version;
  const next = comments.isError ? null : comments.data?.nextCursor;
  const rows = comments.isError ? [] : (comments.data?.items ?? []);
  const failure = save.error ?? comments.error;
  const canPost = !save.pending && draft.ready;
  return (
    <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={styles.content}>
      {current ? (
        <SettingsGroup>
          {draft.quote ? (
            <SettingsRow key="quote" title={draft.quote.text} />
          ) : sections.length ? (
            <MenuPicker
              key="section"
              label={t`Section`}
              placeholder={t`Choose a section`}
              choices={draft.choices.map(({ value, label }) => ({ key: value, label }))}
              value={draft.section}
              disabled={save.pending}
              onChange={draft.setSection}
            />
          ) : (
            <SettingsInputRow
              key="section"
              accessibilityLabel={t`Section name`}
              placeholder={t`Section name`}
              maxLength={200}
              value={draft.sectionName}
              editable={!save.pending}
              onChangeText={draft.setSectionName}
            />
          )}
          <SettingsInputRow
            key="body"
            accessibilityLabel={t`Comment`}
            placeholder={t`Write a comment`}
            multiline
            maxLength={draft.maxLength}
            autoFocus={Boolean(draft.quote)}
            value={draft.body}
            editable={!save.pending}
            onChangeText={draft.setBody}
          />
          <SettingsRow
            key="post"
            title={t`Post comment`}
            prominent
            disabled={!canPost}
            onPress={() => {
              if (canPost) draft.post(save.run);
            }}
          />
        </SettingsGroup>
      ) : (
        <SettingsGroup>
          <SettingsRow title={t`Back to latest`} onPress={onLatest} />
        </SettingsGroup>
      )}
      {failure ? (
        <Text accessibilityRole="alert" style={[styles.notice, { color: tokens.destructive }]}>
          {errorText(failure)}
        </Text>
      ) : null}
      {!comments.isPending && !failure && rows.length === 0 ? (
        <Text
          style={[styles.notice, { color: tokens.mutedForeground }]}
        >{t`No comments yet.`}</Text>
      ) : null}
      {rows.map((comment) => {
        const { canResolve, canAsk, draftId } = pageCommentActions(page, comment);
        const version = comment.version;
        return (
          <SettingsGroup key={comment.id}>
            <View key="body" style={styles.comment}>
              <Text style={{ color: tokens.foreground, fontWeight: "600" }}>{comment.section}</Text>
              <Text style={{ color: tokens.mutedForeground }}>
                {comment.author || t`Deleted account`}
              </Text>
              <Text style={{ color: tokens.mutedForeground }}>
                {new Date(comment.createdAt).toLocaleDateString(dateLocale)}
              </Text>
              <Text selectable style={{ color: tokens.foreground }}>
                {comment.body}
              </Text>
              <CommentStatus comment={comment} latest={page.currentVersion} />
            </View>
            <SettingsRow
              key="version"
              title={t`Revision ${ph({ version })}`}
              chevron="right"
              onPress={() =>
                onRevision(version, {
                  section: comment.section,
                  sectionOccurrence: comment.sectionOccurrence,
                })
              }
            />
            {draftId ? (
              <SettingsRow
                key="draft"
                title={t`Preview draft`}
                chevron="right"
                onPress={() => onDraft(draftId)}
              />
            ) : null}
            {canAsk ? (
              <SettingsRow
                key="ask"
                title={t`Ask bot to revise`}
                disabled={save.pending}
                onPress={() =>
                  save.run({ kind: "ask", id: comment.id, retryOf: comment.revision?.id })
                }
              />
            ) : null}
            {canResolve ? (
              <SettingsRow
                key="resolve"
                title={comment.resolvedAt ? t`Reopen` : t`Resolve`}
                disabled={save.pending}
                onPress={() =>
                  save.run({ kind: "resolve", id: comment.id, resolved: !comment.resolvedAt })
                }
              />
            ) : null}
          </SettingsGroup>
        );
      })}
      {cursor || next ? (
        <SettingsGroup>
          {cursor ? (
            <SettingsRow
              key="latest"
              title={t`Newest comments`}
              onPress={() => setCursor(undefined)}
            />
          ) : null}
          {next ? (
            <SettingsRow key="older" title={t`Older comments`} onPress={() => setCursor(next)} />
          ) : null}
        </SettingsGroup>
      ) : null}
    </ScrollView>
  );
}

function CommentStatus({ comment, latest }: { comment: PageComment; latest: number }) {
  const tokens = useMobileTokens();
  const label = pageCommentStatusLabel(comment, latest);
  return label ? <Text style={{ color: tokens.mutedForeground }}>{label}</Text> : null;
}

const styles = StyleSheet.create({
  content: { paddingVertical: 16, gap: 12 },
  comment: { padding: 16, gap: 6 },
  notice: { paddingHorizontal: 20 },
});
