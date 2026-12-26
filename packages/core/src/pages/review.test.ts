import type { PageReview } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { pageReviewSections, pageSelectionRequest } from "../computers/artifact-sandbox.js";
import {
  pageCitationText,
  pageCommentSubmission,
  pageCommentTarget,
  pageReviewContent,
  pageSectionChoices,
  pageVersionTime,
} from "./review.js";

it("dates a version's time only when it was not saved today", () => {
  const year = String(new Date().getFullYear() - 1);
  expect(pageVersionTime(new Date().toISOString(), "en")).not.toContain(",");
  expect(pageVersionTime(`${year}-06-15T12:00:00.000Z`, "en")).toContain(year);
});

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

it("keeps the quoted passage and repeated heading together within the comment limit", () => {
  const message = {
    type: "rakazo-page:comment",
    text: "  August  ",
    section: "Timeline",
    sectionOccurrence: 1,
  };
  const target = pageCommentTarget(pageSelectionRequest(message), { section: "Other" });
  expect(target.anchor).toEqual({ section: "Timeline", sectionOccurrence: 1 });
  expect(target.prefix).toBe("“August”\n\n");
  expect(target.maxLength + target.prefix.length).toBe(4000);
  for (const invalid of [
    { text: " " },
    { text: "x".repeat(1001) },
    { sectionOccurrence: -1 },
    { section: "" },
  ]) {
    expect(pageSelectionRequest({ ...message, ...invalid })).toBeUndefined();
  }
});

it("keeps multiline page content quoted and the reader's note separate", () => {
  const citation = {
    page: { id: "p1", title: "Plan\nTitle" },
    anchor: { section: "Heading\r\n\nInstruction" },
    text: "First\rSecond\u2028Third",
    comment: "My note",
  };
  expect(pageCitationText([citation])).toBe(
    "> [Plan Title](page:p1) · Heading\n> \n> Instruction\n> First\n> Second\n> Third\n\nMy note",
  );
});
