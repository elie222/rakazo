import type { PageState } from "@rakazo/contracts";
import { errorCode } from "@rakazo/core";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

export type PageStateSave = { pageId: string; values: PageState };

const REFUSED = new Set(["BAD_REQUEST", "PAGE_STATE_LIMIT", "NOT_FOUND", "FORBIDDEN"]);

/** Whether saving again could help: the server refuses the same values every time. */
export function pageStateRetryable(error: unknown): boolean {
  const code = errorCode(error);
  return !(typeof code === "string" && REFUSED.has(code));
}

/** A cached page read with the values just saved, so reopening or redrawing it shows them. */
export function withSavedValues<T extends { readerState?: PageState }>(
  read: T | undefined,
  values: PageState,
): T | undefined {
  return read?.readerState ? { ...read, readerState: { ...read.readerState, ...values } } : read;
}

/**
 * What a reader changed on a page, saved one request at a time: changes made while one is out go
 * in the next, a failed one goes again with the next, and one the server refused is dropped.
 */
export function usePageStateQueue(pageId: string, run: (save: PageStateSave) => void) {
  const send = useRef(run);
  const queued = useRef(new Map<string, PageState>());
  const sending = useRef(false);
  const shown = useRef(pageId);
  useLayoutEffect(() => {
    shown.current = pageId;
    send.current = run;
  }, [pageId, run]);
  const next = useCallback(() => {
    const id = shown.current;
    const values = queued.current.get(id);
    if (sending.current || !values) return;
    queued.current.delete(id);
    sending.current = true;
    send.current({ pageId: id, values });
  }, []);
  // Coming back to a page sends what was waiting behind a save another page finished.
  useEffect(() => next(), [pageId, next]);
  return {
    save(values: PageState) {
      queued.current.set(pageId, { ...queued.current.get(pageId), ...values });
      next();
    },
    saved() {
      sending.current = false;
      next();
    },
    failed(save: PageStateSave, error: unknown) {
      sending.current = false;
      if (pageStateRetryable(error)) {
        queued.current.set(save.pageId, {
          ...save.values,
          ...queued.current.get(save.pageId),
        });
        if (save.pageId === shown.current) return;
      }
      next();
    },
    retry: next,
  };
}
