import type { PageSectionAnchor } from "@rakazo/contracts";
import type { PageCommentSubmission, PageSelection } from "@rakazo/core";
import { pageCommentSubmission, pageCommentTarget, pageSectionChoices } from "@rakazo/core";
import { useRef, useState } from "react";

export type CommentAction =
  | { kind: "resolve"; id: string; resolved: boolean }
  | { kind: "ask"; id: string; retryOf?: string }
  | ({ kind: "add" } & PageCommentSubmission);

export function usePageComment(
  version: number,
  sections: readonly PageSectionAnchor[],
  selection?: PageSelection,
) {
  const [section, setSection] = useState("");
  const [sectionName, setSectionName] = useState("");
  const [quote, setQuote] = useState(selection);
  const [body, setBody] = useState("");
  const lastSubmission = useRef<PageCommentSubmission>(undefined);
  const choices = pageSectionChoices(sections);
  const selected = choices.find(({ value }) => value === section);
  const { anchor, prefix, maxLength } = pageCommentTarget(
    quote,
    choices.length ? selected?.anchor : { section: sectionName },
  );
  const ready = Boolean(anchor?.section.trim() && body.trim());
  return {
    section: selected?.value ?? "",
    setSection,
    sectionName,
    setSectionName,
    quote,
    body,
    setBody,
    choices,
    maxLength,
    ready,
    post(run: (action: CommentAction) => void) {
      if (!ready || !anchor) return;
      const submission = pageCommentSubmission(
        { version, ...anchor, body: prefix + body.trim() },
        lastSubmission.current,
      );
      lastSubmission.current = submission;
      run({ kind: "add", ...submission });
    },
    posted() {
      setQuote(undefined);
      setBody("");
      lastSubmission.current = undefined;
    },
  };
}
