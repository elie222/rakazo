import type { ComposerMentionBinding } from "@rakazo/core";
import type { ClipboardEvent } from "react";
import { useState } from "react";
import { isFilePaste } from "../../../lib/composer/pending-attachments";

type ComposerLargePaste = {
  text: string;
  before: { text: string; bindings: ComposerMentionBinding[] };
  start: number;
  end: number;
};

export function useComposerPaste(options: {
  disabled?: boolean;
  threshold: number;
  getBefore: () => { text: string; bindings: ComposerMentionBinding[] };
  pickAttachments: (files: FileList) => void;
  onAttachmentPick: (files: readonly File[]) => boolean;
  rememberSelection: (textarea: HTMLTextAreaElement) => void;
  updateDraft: (nextText: string, caret?: number) => void;
  markEdited: () => void;
  commitComposition: (next: ComposerLargePaste["before"]) => void;
  updatePickers: (
    text: string,
    start: number,
    end: number,
    bindings: ComposerMentionBinding[],
  ) => void;
  setPendingCaret: (range: { start: number; end: number }) => void;
}) {
  const [largePaste, setLargePaste] = useState<ComposerLargePaste | null>(null);

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const clipboardData = event.clipboardData;
    if (options.disabled || !clipboardData) return;
    const text = clipboardData.getData("text/plain");
    const files = isFilePaste(clipboardData);
    if (!files && text.length <= options.threshold) return;
    event.preventDefault();
    if (files) options.pickAttachments(clipboardData.files);
    if (!text) return;
    const textarea = event.currentTarget;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const before = options.getBefore();
    options.rememberSelection(textarea);
    const caret = start + text.length;
    options.updateDraft(`${before.text.slice(0, start)}${text}${before.text.slice(end)}`, caret);
    options.setPendingCaret({ start: caret, end: caret });
    if (!files) setLargePaste({ text, before, start, end });
  }

  function attachLargePaste() {
    if (!largePaste || options.disabled) return;
    const file = new File([largePaste.text], "pasted-text.txt", { type: "text/plain" });
    if (!options.onAttachmentPick([file])) return;
    options.markEdited();
    options.commitComposition(largePaste.before);
    options.updatePickers(
      largePaste.before.text,
      largePaste.start,
      largePaste.end,
      largePaste.before.bindings,
    );
    options.setPendingCaret({ start: largePaste.start, end: largePaste.end });
  }

  return {
    largePaste,
    clearLargePaste: () => setLargePaste(null),
    handlePaste,
    attachLargePaste,
  };
}
