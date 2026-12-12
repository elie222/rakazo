import { newClientId } from "@rakazo/core";
import { useSyncExternalStore } from "react";

type DraftContents = {
  text: string;
  files: File[];
  nonce: string;
};

type TaskDraft = DraftContents & {
  sending: DraftContents | null;
  imageRefusal: string | null;
};

const EMPTY_DRAFT: TaskDraft = {
  text: "",
  files: [],
  nonce: "",
  sending: null,
  imageRefusal: null,
};

const drafts = new Map<string, TaskDraft>();
const listeners = new Map<string, Set<() => void>>();

function notify(key: string): void {
  const subs = listeners.get(key);
  if (!subs) return;
  for (const listener of subs) listener();
}

function subscribe(key: string, listener: () => void): () => void {
  let subs = listeners.get(key);
  if (!subs) {
    subs = new Set();
    listeners.set(key, subs);
  }
  subs.add(listener);
  return () => {
    subs?.delete(listener);
    if (subs?.size === 0) listeners.delete(key);
  };
}

function getTaskDraft(key: string): TaskDraft {
  return drafts.get(key) ?? EMPTY_DRAFT;
}

export function useTaskDraft(key: string): TaskDraft {
  return useSyncExternalStore(
    (listener) => subscribe(key, listener),
    () => getTaskDraft(key),
  );
}

function updateDraft(key: string, next: TaskDraft): void {
  if (!next.text && !next.files.length && !next.sending && !next.imageRefusal) {
    drafts.delete(key);
  } else {
    drafts.set(key, next);
  }
  notify(key);
}

/** Sets draft text and rotates the send nonce so edited retries never replay an earlier send. */
export function setTaskDraftText(key: string, text: string): void {
  const current = getTaskDraft(key);
  updateDraft(key, {
    ...current,
    text,
    nonce: newClientId(),
    imageRefusal: null,
  });
}

/** Appends dictated words directly to the draft store so leaving a task mid-transcription keeps them. */
export function appendTaskDraftText(key: string, words: string): void {
  const trimmed = words.trim();
  if (!trimmed) return;
  const current = getTaskDraft(key);
  const sep = current.text && !/\s$/.test(current.text) ? " " : "";
  updateDraft(key, {
    ...current,
    text: `${current.text}${sep}${trimmed}`,
    nonce: newClientId(),
    imageRefusal: null,
  });
}

export function addTaskDraftFiles(key: string, added: File[]): void {
  if (!added.length) return;
  const current = getTaskDraft(key);
  updateDraft(key, {
    ...current,
    files: [...current.files, ...added],
    nonce: newClientId(),
    imageRefusal: null,
  });
}

export function removeTaskDraftFile(key: string, index: number): void {
  const current = getTaskDraft(key);
  const files = current.files.filter((_, place) => place !== index);
  updateDraft(key, {
    ...current,
    files,
    nonce: newClientId(),
    imageRefusal: null,
  });
}

/** New input belongs to the next message even while the submitted draft is in flight. */
export function beginTaskDraftSend(key: string): DraftContents | null {
  const current = getTaskDraft(key);
  if (current.sending || (!current.text.trim() && !current.files.length)) return null;
  const submitted = { text: current.text, files: current.files, nonce: current.nonce };
  updateDraft(key, { ...EMPTY_DRAFT, sending: submitted });
  return submitted;
}

export function failTaskDraftSend(
  key: string,
  submitted: DraftContents,
  imageRefusal: string | null,
): void {
  const current = getTaskDraft(key);
  if (current.sending !== submitted) return;
  const sep = submitted.text && current.text && !/\s$/.test(submitted.text) ? " " : "";
  updateDraft(key, {
    text: submitted.text + sep + current.text,
    files: [...submitted.files, ...current.files],
    nonce: current.nonce || submitted.nonce,
    sending: null,
    imageRefusal: current.nonce ? null : imageRefusal,
  });
}

/** On success release only the submitted draft, even if the box has since unmounted. */
export function clearTaskDraft(key: string, submitted?: DraftContents): void {
  const current = getTaskDraft(key);
  if (submitted && current.sending !== submitted) return;
  updateDraft(key, submitted ? { ...current, sending: null } : EMPTY_DRAFT);
}
