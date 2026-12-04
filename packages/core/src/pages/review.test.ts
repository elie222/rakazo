import type { PageComment, PageReview } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { pageReviewSections } from "../computers/artifact-sandbox.js";
import {
  pageCommentSubmission,
  pageOpenComments,
  pageReviewContent,
  pageSectionChoices,
} from "./review.js";

it("reuses a lost comment submission only for the same normalized draft and revision", () => {
  const draft = { version: 1, section: "Summary", body: "Clarify the dates." };
  const first = pageCommentSubmission(draft);

  expect(pageCommentSubmission({ ...draft, body: ` ${draft.body}\n` }, first)).toBe(first);
  for (const change of [
    { body: "Clarify the date." },
    { section: "Timeline" },
    { sectionOccurrence: 1 },
    { version: 2 },
  ]) {
    expect(pageCommentSubmission({ ...draft, ...change }, first).submissionId).not.toBe(
      first.submissionId,
    );
  }
});

it("uses only the authorized review and matching revision's headings", () => {
  const page: PageReview = {
    id: "page",
    title: "Review",
    code: "reviewed page",
    images: { hotel: "image-1" },
    version: 1,
    currentVersion: 2,
    owner: false,
    canRequestRevision: false,
  };
  const sections = [{ section: "Earlier heading" }];
  const shown = { code: page.code, images: page.images, version: 1 };
  const draft = { code: "cached draft", images: {} };
  expect(
    pageReviewContent({ page, showingDraft: false, reported: { version: 1, sections } }),
  ).toEqual({ shown, sections });
  expect(
    pageReviewContent({ page, showingDraft: false, reported: { version: 2, sections } }),
  ).toEqual({ shown, sections: [] });
  expect(pageReviewContent({ page, showingDraft: true, draft })).toEqual({
    shown: undefined,
    sections: [],
  });
  expect(pageReviewContent({ page: { ...page, owner: true }, showingDraft: true, draft })).toEqual({
    shown: { ...draft, version: 1 },
    sections: [],
  });
  expect(pageReviewContent({ page: undefined, showingDraft: true, draft })).toEqual({
    shown: undefined,
    sections: [],
  });
});

it("offers distinct choices for repeated headings and accepts labels from older runtimes", () => {
  const type = "rakazo-page:sections";
  const sections = ["Timeline", "Timeline"];
  const first = { section: "Timeline", sectionOccurrence: 0 };
  const second = { section: "Timeline", sectionOccurrence: 1 };
  const anchors = [first, second, first, { section: "Invalid", sectionOccurrence: -1 }];

  const choices = pageSectionChoices(pageReviewSections({ type, sections, anchors })!);
  expect(choices.map(({ label, anchor }) => ({ label, anchor }))).toEqual([
    { label: "Timeline (1)", anchor: first },
    { label: "Timeline (2)", anchor: second },
  ]);
  expect(choices[0]?.value).not.toBe(choices[1]?.value);
  expect(pageReviewSections({ type, sections })).toEqual([{ section: "Timeline" }]);
});

it("hands the owner only the latest revision's open comments, oldest first", () => {
  const page: PageReview = {
    id: "page",
    title: "Plan",
    code: "page",
    images: {},
    version: 2,
    currentVersion: 2,
    owner: true,
    canRequestRevision: true,
  };
  const comment = (id: string, createdAt: string, change: Partial<PageComment> = {}) => ({
    id,
    version: 2,
    section: "Summary",
    body: id,
    author: "Reviewer",
    mine: false,
    createdAt,
    resolvedAt: null,
    revision: null,
    ...change,
  });
  const comments = [
    comment("newer", "2026-12-02T00:00:00.000Z"),
    comment("resolved", "2026-12-01T12:00:00.000Z", { resolvedAt: "2026-12-01T13:00:00.000Z" }),
    comment("earlier revision", "2026-11-30T00:00:00.000Z", { version: 1 }),
    comment("older", "2026-12-01T00:00:00.000Z"),
  ];
  expect(pageOpenComments(page, comments).map(({ id }) => id)).toEqual(["older", "newer"]);
  expect(pageOpenComments({ ...page, owner: false }, comments)).toEqual([]);
  expect(pageOpenComments({ ...page, version: 1 }, comments)).toEqual([]);
  expect(pageOpenComments({ ...page, canRequestRevision: false }, comments)).toEqual([]);
});
