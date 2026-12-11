import { newClientId } from "@rakazo/core";
import { useSyncExternalStore } from "react";

type TaskDraft = {
  text: string;
  files: File[];
  nonce: string;
  sending: boolean;
  imageRefusal: string | null;
};

const EMPTY_DRAFT: TaskDraft = {
  text: "",
  files: [],
  nonce: "",
  sending: false,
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

/** Ensures a draft has a stable send nonce before submitting and marks it in flight. */
export function beginTaskDraftSend(key: string): TaskDraft {
  const current = getTaskDraft(key);
  const next: TaskDraft = {
    ...current,
    nonce: current.nonce || newClientId(),
    sending: true,
    imageRefusal: null,
  };
  updateDraft(key, next);
  return next;
}

export function failTaskDraftSend(key: string, imageRefusal: string | null): void {
  const current = getTaskDraft(key);
  updateDraft(key, {
    ...current,
    sending: false,
    imageRefusal,
  });
}

/** Clears the draft on send success, whether or not the reply box is currently mounted. */
export function clearTaskDraft(key: string): void {
  drafts.delete(key);
  notify(key);
}
