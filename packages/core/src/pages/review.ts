import type { PageComment, PageImages, PageReview, PageSectionAnchor } from "@rakazo/contracts";
import { pageLink, quotePageContent } from "../messages/page-links.js";
import { newClientId } from "../primitives/client-id.js";
import { sliceWellFormed } from "../primitives/slice-well-formed.js";

/** When a page version was saved: the time alone today, with the date before that. */
export function pageVersionTime(iso: string, locale?: string): string {
  const date = new Date(iso);
  const today = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(locale || undefined, {
    ...(today ? {} : { dateStyle: "medium" }),
    timeStyle: "short",
  }).format(date);
}

/**
 * The name a page has once an earlier version is restored: that version's own, unless the page was
 * renamed since its last save. Only saves keep names, so the restore would lose that one.
 */
export function restoredPageTitle(name: string, savedName: string, restoredName: string): string {
  return name === savedName ? restoredName : name;
}

type PageCommentDraft = Pick<PageComment, "version" | "body"> & PageSectionAnchor;
export type PageCommentSubmission = PageCommentDraft & { submissionId: string };
export type PageReviewSections = { version: number; sections: PageSectionAnchor[] };
export type PageShown = { code: string; images: PageImages; version: number };

export function pageReviewContent({
  page,
  showingDraft,
  draft,
  reported,
}: {
  page: PageReview | undefined;
  showingDraft: boolean;
  draft?: { code: string; images: PageImages };
  reported?: PageReviewSections;
}): { shown: PageShown | undefined; sections: PageSectionAnchor[] } {
  if (!page) return { shown: undefined, sections: [] };
  if (showingDraft)
    return {
      shown: page.owner && draft ? { ...draft, version: page.version } : undefined,
      sections: [],
    };
  return {
    shown: { code: page.code, images: page.images, version: page.version },
    sections: reported?.version === page.version ? reported.sections : [],
  };
}

export function pageCommentSubmission(
  draft: PageCommentDraft,
  previous?: PageCommentSubmission,
): PageCommentSubmission {
  const { version, sectionOccurrence } = draft;
  const section = draft.section.trim();
  const body = draft.body.trim();
  if (
    previous?.version === version &&
    previous.section === section &&
    previous.sectionOccurrence === sectionOccurrence &&
    previous.body === body
  )
    return previous;
  return { version, section, sectionOccurrence, body, submissionId: newClientId() };
}

export function pageCommentActions(page: PageReview, comment: PageComment) {
  const canResolve = page.owner || comment.mine;
  const revision = comment.revision;
  const canRevise =
    page.canRequestRevision &&
    comment.version === page.version &&
    page.version === page.currentVersion &&
    !comment.resolvedAt;
  return {
    canResolve,
    canAsk:
      canResolve &&
      canRevise &&
      (!revision || revision.status === "failed" || revision.status === "cancelled"),
    draftId: page.owner && canRevise && revision?.status === "ready" ? revision.id : null,
  };
}

export function pageSectionChoices(sections: readonly PageSectionAnchor[]) {
  const repeated = new Set(
    sections.filter(({ sectionOccurrence }) => (sectionOccurrence ?? 0) > 0).map((s) => s.section),
  );
  return sections.map((anchor) => ({
    value: JSON.stringify([anchor.section, anchor.sectionOccurrence]),
    label: repeated.has(anchor.section)
      ? `${anchor.section} (${(anchor.sectionOccurrence ?? 0) + 1})`
      : anchor.section,
    anchor,
  }));
}

export type PageSelection = { anchor: PageSectionAnchor; text: string };

export function pageCommentTarget(
  selection: PageSelection | undefined,
  anchor: PageSectionAnchor | undefined,
) {
  const prefix = selection ? `“${selection.text}”\n\n` : "";
  return { anchor: selection?.anchor ?? anchor, prefix, maxLength: 4000 - prefix.length };
}

export function selectionComment(selected: string, anchor?: PageSectionAnchor) {
  const text = selected.length > 1000 ? `${sliceWellFormed(selected, 999).trimEnd()}…` : selected;
  return { text, ...(anchor ?? { section: sliceWellFormed(text, 200) }) };
}

export function selectionPlacement(
  rect: { top: number; bottom: number; left: number; width: number },
  width: number,
  height: number,
  viewportWidth: number,
  viewportTop = 0,
  viewportBottom = Infinity,
) {
  const above = rect.top >= viewportTop + height + 8;
  return {
    top: above
      ? rect.top - 8
      : Math.max(viewportTop, Math.min(rect.bottom + 8, viewportBottom - height - 8)),
    left: Math.min(
      Math.max(rect.left + rect.width / 2, width / 2 + 8),
      viewportWidth - width / 2 - 8,
    ),
    above,
  };
}

export type PageCitation = PageSelection & {
  page: { id: string; title: string };
  comment?: string;
};

export function citationKey({ page, anchor, text }: PageCitation) {
  return JSON.stringify([page.id, anchor.section, anchor.sectionOccurrence, text]);
}

// A page passage isn't part of the transcript message that contains its card.
export function pageCitationText(citations: readonly PageCitation[], pageId?: string) {
  return citations
    .map(({ page, anchor, text, comment }) => {
      const source = page.id === pageId ? anchor.section : `${pageLink(page)} · ${anchor.section}`;
      return [quotePageContent(`${source}\n${text}`), comment?.trim()].filter(Boolean).join("\n\n");
    })
    .join("\n\n");
}
